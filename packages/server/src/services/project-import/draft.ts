/**
 * The normalised import draft (plan 3.2, phase 1). Contract between the source parsers and the import service:
 *
 * - A parser (`parseAwmJson`, `parseCsvImport`, `parseTrello`) is pure: `(content, options) -> ImportDraft` (+ its
 *   preview extras), no DB access. A file it cannot read at all (not JSON, not the expected format, newer `version`)
 *   throws `InvalidInputError` (400). Row-level problems go into `errors` / `warnings` with the 1-based `row` (CSV:
 *   file line; JSON: task / card index + 1) and the parser keeps going.
 * - Every `DraftTask` value is already an AWM value: a valid `Status` / `Priority` / `Estimate`; text is not trimmed
 *   to the limits (the service truncates with a warning: title 300, description 10000, ...). `ref` is the task's id
 *   in the file (unique among the draft's tasks; null = none) and `blockedBy` lists refs of other draft tasks: the
 *   service maps them to batch keys, an unknown ref is an error, a self ref is dropped.
 * - Labels and milestones are referenced by NAME (case-insensitive). `labels` / `milestones` of the draft only carry
 *   extra data for names the tasks use (label colour, milestone description / due date); a used name the draft does
 *   not list is created with defaults (`createLabels` / `createMilestones`, default true).
 * - `skipped` counts source rows the parser left out on purpose (blank title, closed Trello card, ...), with a
 *   warning each; `rows` counts every source row / item considered (tasks + skipped).
 * - `ignoredFields` counts fields the parser recognised but cannot import yet (later tickets, plan 2.4) or did not
 *   know: name -> number of tasks; the service reports them once as `Ignored fields: parentRef (14 tasks)`.
 * - Duplicate titles, the caps (IMPORT_MAX_TASKS, 100 subtasks, 10 labels, 20 blockedBy), `skipDuplicateTitles`,
 *   `createLabels` / `createMilestones` and the review gate are the service's job, the same for every source.
 */
import type { Estimate, ImportIssue, LabelColor, Priority, Status, SubtaskModel, SubtaskStatus } from '@awm/shared';

export interface DraftSubtask {
  title: string;
  status: SubtaskStatus;
  estimate: Estimate | null;
  model: SubtaskModel | null;
  notes: string | null;
  files: string[];
  commits: string[];
}

export interface DraftComment {
  body: string;
  /** Original author name; null = unknown. */
  author: string | null;
  /** Original ISO-8601 time; null = unknown. */
  createdAt: string | null;
}

export interface DraftNoteEntry {
  body: string;
  /** Original author name (kept as the entry's author name); null = the importing actor. */
  author: string | null;
  /** Index into the task's `subtasks`; absent = a task-level entry. */
  subtaskIndex?: number;
}

/** What the file said that AWM does not store as is (recorded in the `task.created` payload `imported`). */
export interface DraftOriginal {
  createdAt?: string;
  completedAt?: string;
  externalRef?: string;
  assignee?: string;
}

/** A custom field definition of the file (awm-json `customFields`); `type` is unchecked (an unknown one is dropped). */
export interface DraftFieldDef {
  name: string;
  type: string;
  options: { name: string; color?: LabelColor }[];
  required: boolean;
  onCard: boolean;
  inList: boolean;
  filterable: boolean;
  archived: boolean;
}

/** A sprint of the file (awm-json `sprints`); `state` is unchecked (the importer always creates it planned). */
export interface DraftSprint {
  name: string;
  goal: string | null;
  startDate: string;
  endDate: string;
  state: string;
}

export interface DraftTask {
  /** 1-based source row for issues (CSV file line, JSON task / card index + 1). */
  row: number;
  /** The task's id in the file (for `blockedBy`); null = none. */
  ref: string | null;
  title: string;
  description: string | null;
  status: Status;
  priority: Priority;
  estimate: Estimate | null;
  /** Archived (applied to done tasks only). */
  archived: boolean;
  /** Label names. */
  labels: string[];
  /** Milestone name; null = none. */
  milestone: string | null;
  /** Sprint name (matched case-insensitively against the project's, then the file's `sprints`); null = backlog. */
  sprint: string | null;
  /** The task's own app type name (awm-json only, CONTRACT "App types"); missing types are created. */
  appType?: string | null;
  /** Refs of other draft tasks. */
  blockedBy: string[];
  /** Ref of the parent draft task (CONTRACT "Parent tasks"); null = none. Unknown ref = warning, dropped. */
  parentRef: string | null;
  /** Due date `YYYY-MM-DD` (CONTRACT "Due dates"); null = none. Parsers drop invalid dates with a warning. */
  dueDate: string | null;
  notes: string | null;
  noteEntries: DraftNoteEntry[];
  /** Task comments (awm-json only), oldest first; the importer writes them with the original author / date in a prefix. */
  comments: DraftComment[];
  /** Handoff summary. */
  summary: { changed: string; remaining: string } | null;
  links: { files: string[]; commits: string[]; prs: string[] };
  subtasks: DraftSubtask[];
  /** Acceptance criteria in order (CONTRACT "Acceptance criteria"); the service trims, validates and caps them. */
  criteria: { text: string; done: boolean }[];
  /** Task documents (`*.md` name, content). */
  documents: { name: string; content: string }[];
  /**
   * Custom field values by field NAME, raw (awm-json: typed values with option names; CSV: the cell text, see
   * `ImportDraft.fieldCells`). The service resolves them with `parseFieldValue(field, raw, 'name')`.
   */
  fields: Record<string, unknown>;
  original: DraftOriginal;
}

export interface DraftLabel {
  name: string;
  /** Unknown / invalid colours are dropped (the next unused palette colour is used). */
  color?: LabelColor;
}

export interface DraftMilestone {
  name: string;
  description?: string | null;
  /** `YYYY-MM-DD`; anything else is dropped with a warning. */
  dueDate?: string | null;
  /** App type name of a milestone the import creates (awm-json only). */
  appType?: string | null;
}

/** A non-blocking relation between two draft tasks (CONTRACT "Task relations"), by ref. */
export interface DraftRelation {
  from: string;
  to: string;
  kind: 'relates' | 'duplicates';
}

export interface ImportDraft {
  tasks: DraftTask[];
  /** Relations between draft tasks (awm-json only); edges to unknown refs are dropped with a warning. */
  relations: DraftRelation[];
  labels: DraftLabel[];
  milestones: DraftMilestone[];
  /** Sprints of the file (awm-json); the service creates the missing ones (planned). CSV has none. */
  sprints: DraftSprint[];
  /** App types of the file (awm-json, `{name, color}` like labels); the service creates the missing ones. */
  appTypes?: DraftLabel[];
  /** Custom field definitions of the file (awm-json); the service creates the missing ones. */
  fieldDefs: DraftFieldDef[];
  /**
   * CSV only: task field values are raw cell strings. `awm` = an AWM export (lists `; `-joined with escapes,
   * `splitList`), `loose` = any other CSV (lists split on `,` / `;`). Absent = values are typed (awm-json).
   */
  fieldCells?: 'awm' | 'loose';
  warnings: ImportIssue[];
  errors: ImportIssue[];
  /** Field name -> number of tasks carrying it (top-level fields count 1). */
  ignoredFields: Record<string, number>;
  /** Source rows / items considered (tasks + skipped). */
  rows: number;
  /** Rows the parser left out on purpose (with a warning each). */
  skipped: number;
}

/** An empty draft to fill. */
export const emptyDraft = (): ImportDraft => ({
  tasks: [],
  relations: [],
  labels: [],
  milestones: [],
  sprints: [],
  fieldDefs: [],
  warnings: [],
  errors: [],
  ignoredFields: {},
  rows: 0,
  skipped: 0,
});

/** A draft task with the defaults (todo, p2, no estimate, nothing linked) and the given fields. */
export const draftTask = (
  row: number,
  title: string,
  fields: Partial<Omit<DraftTask, 'row' | 'title'>> = {},
): DraftTask => ({
  row,
  ref: null,
  title,
  description: null,
  status: 'todo',
  priority: 'p2',
  estimate: null,
  archived: false,
  labels: [],
  milestone: null,
  sprint: null,
  blockedBy: [],
  parentRef: null,
  dueDate: null,
  notes: null,
  noteEntries: [],
  comments: [],
  summary: null,
  links: { files: [], commits: [], prs: [] },
  subtasks: [],
  criteria: [],
  documents: [],
  fields: {},
  original: {},
  ...fields,
});

/** A draft subtask with the defaults (todo, no estimate / model / notes / links). */
export const draftSubtask = (title: string, fields: Partial<Omit<DraftSubtask, 'title'>> = {}): DraftSubtask => ({
  title,
  status: 'todo',
  estimate: null,
  model: null,
  notes: null,
  files: [],
  commits: [],
  ...fields,
});

/** Adds a warning (`row` omitted when undefined). */
export const warn = (draft: Pick<ImportDraft, 'warnings'>, message: string, row?: number): void => {
  draft.warnings.push(row === undefined ? { message } : { row, message });
};

/** Adds an error (`row` omitted when undefined). */
export const fail = (draft: Pick<ImportDraft, 'errors'>, message: string, row?: number): void => {
  draft.errors.push(row === undefined ? { message } : { row, message });
};

/** Counts one task carrying the ignored field `name`. */
export const ignoreField = (draft: Pick<ImportDraft, 'ignoredFields'>, name: string, n = 1): void => {
  draft.ignoredFields[name] = (draft.ignoredFields[name] ?? 0) + n;
};
