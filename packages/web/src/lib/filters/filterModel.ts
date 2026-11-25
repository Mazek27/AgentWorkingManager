import type {
  Agent,
  AppTypeWithCount,
  CustomField,
  Milestone,
  Priority,
  Label as ProjectLabel,
  SprintWithStats,
  Status,
  TaskPageSort,
} from '@awm/shared';
import { fieldRef, isSortableFieldType } from '@awm/shared';
import { roleFilterOptions } from '@/lib/agents/agentRoles';
import {
  boolClause,
  boolValue,
  choiceValue,
  clauseOf,
  filterableFields,
  pickChoice,
  unknownClauses,
  withClause,
} from '@/lib/fields/fieldFilters';
import { pickLabelFilter } from '@/lib/tasks/labels';
import { PRIORITY_STYLE, priorityOptions } from '@/lib/tasks/priority';
import type { EpicOption } from '@/lib/tasks/projectTasks';
import { statusLabel } from '@/lib/tasks/status';
import { type FilterCounts, hasLabelFilter, type UiDueFilter, type UiFilters } from '@/lib/tasks/taskFilters';

/**
 * The filter menu model (AWM-614): the URL filters (`UiFilters`, CONTRACT "Task list filters") as groups of options
 * and a `FilterValue` (group id -> chosen option ids). Pure; the URL stays the single source of state, so deep
 * links and saved views read and write exactly the params they did before.
 */
export interface FilterOption {
  id: string;
  label: string;
  /** Number shown after the label (status counts). */
  count?: number;
}

export interface FilterGroup {
  id: string;
  label: string;
  /** Text before the value on its chip (`Priority: P0`); '' = the option label alone. */
  chipPrefix: string;
  options: FilterOption[];
  /** One option at most (ticking another replaces it). */
  single: boolean;
}

export type FilterValue = Record<string, string[]>;

export interface FilterChip {
  /** Stable key: `<groupId>:<optionId>`. */
  key: string;
  groupId: string;
  optionId: string;
  label: string;
}

export interface FilterModelInput {
  filters: UiFilters;
  counts: FilterCounts;
  agents: readonly Agent[];
  milestones?: readonly Milestone[];
  sprints?: readonly SprintWithStats[];
  labels?: readonly ProjectLabel[];
  appTypes?: readonly Pick<AppTypeWithCount, 'id' | 'name'>[];
  fields?: readonly CustomField[];
  epics?: readonly EpicOption[];
  /** The status group is dropped (the board's columns are the status filter). */
  hideStatus?: boolean;
  /** The project has the review gate on: always offer "In review". */
  showReview?: boolean;
}

const STATUS_IDS: readonly Status[] = ['todo', 'in_progress', 'blocked', 'in_review', 'done'];
const DUE: FilterOption[] = [
  { id: 'overdue', label: 'Overdue' },
  { id: 'soon', label: 'Due soon' },
  { id: 'none', label: 'No due date' },
];
/** The boolean URL filters, shown as one "Show" group. */
export const FLAG_IDS = ['epic', 'orphaned', 'needsInput', 'archived'] as const;
const FIELD_PREFIX = 'field:';
/** Group id of the chips for clauses with no checkbox (unknown fields, number / date ranges). */
export const CLAUSE_GROUP = 'fieldClause';
/** Group id of the "Updated from / to" date range chip. */
export const UPDATED_GROUP = 'updated';

const extraOption = (id: string, label: string): FilterOption[] => (id ? [{ id, label }] : []);

/** The groups for a project (status, priority, labels, milestone, sprint, epic, assignee, role, due, flags, fields). */
export function buildFilterGroups(input: FilterModelInput): FilterGroup[] {
  const { filters, counts, agents } = input;
  const milestones = input.milestones ?? [];
  const sprints = input.sprints ?? [];
  const labels = input.labels ?? [];
  const epics = input.epics ?? [];
  const appTypes = input.appTypes ?? [];
  const groups: FilterGroup[] = [];

  if (!input.hideStatus) {
    const reviewTab = input.showReview || (counts.in_review ?? 0) > 0 || filters.status === 'in_review';
    groups.push({
      id: 'status',
      label: 'Status',
      chipPrefix: 'Status',
      single: true,
      options: STATUS_IDS.filter((s) => s !== 'in_review' || reviewTab).map((s) => ({
        id: s,
        label: statusLabel(s),
        count: counts[s] ?? 0,
      })),
    });
  }

  groups.push({
    id: 'priority',
    label: 'Priority',
    chipPrefix: 'Priority',
    single: false,
    options: priorityOptions().map((o) => ({ id: o.value, label: PRIORITY_STYLE[o.value as Priority].short })),
  });

  if (labels.length > 0 || hasLabelFilter(filters.label)) {
    const known = new Set(labels.map((l) => l.id));
    const picked = filters.label === 'none' ? [] : filters.label;
    groups.push({
      id: 'label',
      label: 'Labels',
      chipPrefix: 'Label',
      single: false,
      options: [
        { id: 'none', label: 'No labels' },
        ...labels.map((l) => ({ id: l.id, label: l.name })),
        ...picked.filter((id) => !known.has(id)).map((id) => ({ id, label: 'Unknown label' })),
      ],
    });
  }

  if (appTypes.length > 0 || hasLabelFilter(filters.appType)) {
    const known = new Set(appTypes.map((t) => t.id));
    const picked = filters.appType === 'none' ? [] : filters.appType;
    groups.push({
      id: 'appType',
      label: 'App type',
      chipPrefix: 'App type',
      single: false,
      options: [
        { id: 'none', label: 'No app type' },
        ...appTypes.map((t) => ({ id: t.id, label: t.name })),
        ...picked.filter((id) => !known.has(id)).map((id) => ({ id, label: 'Unknown app type' })),
      ],
    });
  }

  if (milestones.length > 0 || filters.milestone) {
    const known = filters.milestone === 'none' || milestones.some((m) => m.id === filters.milestone);
    groups.push({
      id: 'milestone',
      label: 'Milestone',
      chipPrefix: 'Milestone',
      single: true,
      options: [
        { id: 'none', label: 'No milestone' },
        ...milestones.map((m) => ({ id: m.id, label: m.name })),
        ...(known ? [] : extraOption(filters.milestone, 'Unknown milestone')),
      ],
    });
  }

  if (sprints.length > 0 || filters.sprint) {
    const known =
      filters.sprint === 'none' || filters.sprint === 'active' || sprints.some((s) => s.id === filters.sprint);
    groups.push({
      id: 'sprint',
      label: 'Sprint',
      chipPrefix: 'Sprint',
      single: true,
      options: [
        { id: 'active', label: 'Active sprint' },
        { id: 'none', label: 'Backlog (no sprint)' },
        ...sprints.map((s) => ({ id: s.id, label: s.name })),
        ...(known ? [] : extraOption(filters.sprint, 'Unknown sprint')),
      ],
    });
  }

  if (epics.length > 0 || filters.parent) {
    const known = filters.parent === 'none' || epics.some((e) => e.id === filters.parent);
    groups.push({
      id: 'parent',
      label: 'Epic',
      chipPrefix: 'Epic',
      single: true,
      options: [
        { id: 'none', label: 'Top-level only' },
        ...epics.map((e) => ({ id: e.id, label: e.title })),
        ...(known ? [] : extraOption(filters.parent, 'Unknown epic')),
      ],
    });
  }

  const knownAgent = filters.agent === 'none' || agents.some((a) => a.id === filters.agent);
  groups.push({
    id: 'agent',
    label: 'Assignee',
    chipPrefix: 'Agent',
    single: true,
    options: [
      { id: 'none', label: 'Unassigned' },
      ...agents.map((a) => ({ id: a.id, label: a.name })),
      ...(knownAgent ? [] : extraOption(filters.agent, 'Unknown agent')),
    ],
  });

  if (agents.some((a) => a.role) || filters.role) {
    groups.push({
      id: 'role',
      label: 'Role',
      chipPrefix: '',
      single: true,
      options: roleFilterOptions()
        .filter((o) => o.value !== '')
        .map((o) => ({ id: o.value, label: o.label })),
    });
  }

  groups.push({ id: 'due', label: 'Due date', chipPrefix: '', single: true, options: DUE });

  const flags: FilterOption[] = [];
  if (epics.length > 0 || filters.epic) flags.push({ id: 'epic', label: 'Epics only' });
  if (counts.orphaned > 0 || filters.orphaned)
    flags.push({ id: 'orphaned', label: 'Orphaned', count: counts.orphaned });
  if (counts.needsInput > 0 || filters.needsInput) {
    flags.push({ id: 'needsInput', label: 'Needs input', count: counts.needsInput });
  }
  flags.push({ id: 'archived', label: 'Show archived', ...(filters.archived ? { count: counts.archived } : {}) });
  groups.push({ id: 'flags', label: 'Show', chipPrefix: '', single: false, options: flags });

  for (const field of filterableFields(input.fields ?? [])) {
    if (field.type === 'choice' || field.type === 'multi_choice') {
      const known = new Set(field.options.map((o) => o.id));
      const picked = choiceValue(clauseOf(filters.fields, field.id));
      groups.push({
        id: FIELD_PREFIX + field.id,
        label: field.name,
        chipPrefix: field.name,
        single: false,
        options: [
          { id: 'none', label: 'None' },
          ...field.options.map((o) => ({ id: o.id, label: o.name })),
          ...picked.filter((v) => v !== 'none' && !known.has(v)).map((v) => ({ id: v, label: 'Unknown option' })),
        ],
      });
    } else if (field.type === 'boolean') {
      groups.push({
        id: FIELD_PREFIX + field.id,
        label: field.name,
        chipPrefix: field.name,
        single: true,
        options: [
          { id: 'true', label: 'Yes' },
          { id: 'false', label: 'No' },
        ],
      });
    }
  }
  return groups;
}

/** The URL filters as a `FilterValue` (only groups that exist and have a choice get a key). */
export function filtersToValue(filters: UiFilters, groups: readonly FilterGroup[]): FilterValue {
  const value: FilterValue = {};
  const set = (id: string, ids: readonly string[]) => {
    if (ids.length > 0 && groups.some((g) => g.id === id)) value[id] = [...ids];
  };
  set('status', filters.status ? [filters.status] : []);
  set('priority', filters.priority);
  set('label', filters.label === 'none' ? ['none'] : filters.label);
  set('appType', filters.appType === 'none' ? ['none'] : filters.appType);
  set('milestone', filters.milestone ? [filters.milestone] : []);
  set('sprint', filters.sprint ? [filters.sprint] : []);
  set('parent', filters.parent ? [filters.parent] : []);
  set('agent', filters.agent ? [filters.agent] : []);
  set('role', filters.role ? [filters.role] : []);
  set('due', filters.due ? [filters.due] : []);
  set(
    'flags',
    FLAG_IDS.filter((f) => filters[f]),
  );
  for (const g of groups) {
    if (!g.id.startsWith(FIELD_PREFIX)) continue;
    const clause = clauseOf(filters.fields, g.id.slice(FIELD_PREFIX.length));
    set(g.id, clause?.op === 'bool' ? [boolValue(clause)] : choiceValue(clause));
  }
  return value;
}

/**
 * The `onChange` patch for one group's new option ids (other URL params untouched; null = unknown group). Label and
 * choice-field groups keep the old rule that "none" and options exclude each other.
 */
export function groupPatch(filters: UiFilters, groupId: string, next: readonly string[]): Partial<UiFilters> | null {
  const first = next[0] ?? '';
  switch (groupId) {
    case 'status':
      return { status: first ? (first as Status) : null };
    case 'priority':
      return { priority: next as Priority[] };
    case 'label':
      return { label: pickLabelFilter(filters.label, [...next]) };
    case 'appType':
      return { appType: pickLabelFilter(filters.appType, [...next]) };
    case 'milestone':
    case 'sprint':
    case 'parent':
    case 'agent':
      return { [groupId]: first } as Partial<UiFilters>;
    case 'role':
      return { role: first as UiFilters['role'] };
    case 'due':
      return { due: first as UiDueFilter };
    case 'flags':
      return Object.fromEntries(FLAG_IDS.map((f) => [f, next.includes(f)])) as Partial<UiFilters>;
    case CLAUSE_GROUP:
      return { fields: filters.fields.filter((c) => !next.includes(c.fieldId)) };
    case UPDATED_GROUP:
      return { from: '', to: '' };
    default: {
      if (!groupId.startsWith(FIELD_PREFIX)) return null;
      const fieldId = groupId.slice(FIELD_PREFIX.length);
      const prev = clauseOf(filters.fields, fieldId);
      // Boolean fields offer "true" / "false"; choice option ids are nanoids, never those words.
      const clause =
        first === 'true' || first === 'false' || prev?.op === 'bool'
          ? boolClause(fieldId, first)
          : pickChoice(fieldId, prev, [...next]);
      return { fields: withClause(filters.fields, fieldId, clause) };
    }
  }
}

/** The option ids after ticking / unticking `optionId` (single groups keep at most one). */
export function toggleOption(group: FilterGroup, current: readonly string[], optionId: string): string[] {
  if (current.includes(optionId)) return current.filter((id) => id !== optionId);
  return group.single ? [optionId] : [...current, optionId];
}

/**
 * One removable chip per chosen option, plus one per field clause with no checkbox (unknown field, number / date
 * range) and one for the "Updated" date range. The search text is not a chip (it has its own box).
 */
export function filterChips(
  groups: readonly FilterGroup[],
  value: FilterValue,
  filters: UiFilters,
  fields: readonly CustomField[] | undefined,
): FilterChip[] {
  const chips: FilterChip[] = [];
  for (const g of groups) {
    for (const optionId of value[g.id] ?? []) {
      const option = g.options.find((o) => o.id === optionId);
      if (!option) continue;
      chips.push({
        key: `${g.id}:${optionId}`,
        groupId: g.id,
        optionId,
        label: g.chipPrefix ? `${g.chipPrefix}: ${option.label}` : option.label,
      });
    }
  }
  if (fields) {
    for (const c of unknownClauses(filters.fields, fields)) {
      chips.push({
        key: `${CLAUSE_GROUP}:${c.fieldId}`,
        groupId: CLAUSE_GROUP,
        optionId: c.fieldId,
        label: 'Unknown field filter',
      });
    }
    for (const f of filterableFields(fields)) {
      const c = clauseOf(filters.fields, f.id);
      if (c?.op === 'range') {
        chips.push({
          key: `${CLAUSE_GROUP}:${f.id}`,
          groupId: CLAUSE_GROUP,
          optionId: f.id,
          label: `${f.name}: ${c.min ?? '...'}${f.type === 'date' ? ' to ' : ' - '}${c.max ?? '...'}`,
        });
      }
    }
  }
  if (filters.from || filters.to) {
    chips.push({
      key: `${UPDATED_GROUP}:range`,
      groupId: UPDATED_GROUP,
      optionId: 'range',
      label: `Updated: ${filters.from || '...'} to ${filters.to || '...'}`,
    });
  }
  return chips;
}

/** The patch that removes one chip (a chip of a group = untick that option). */
export function removeChipPatch(chip: FilterChip, value: FilterValue, filters: UiFilters): Partial<UiFilters> | null {
  if (chip.groupId === CLAUSE_GROUP) return groupPatch(filters, CLAUSE_GROUP, [chip.optionId]);
  return groupPatch(
    filters,
    chip.groupId,
    (value[chip.groupId] ?? []).filter((id) => id !== chip.optionId),
  );
}

/** A row of the flattened menu: a group header or one of its options (only the options of open groups). */
export type FilterRow = { kind: 'group'; groupId: string } | { kind: 'option'; groupId: string; optionId: string };

export function flattenRows(groups: readonly FilterGroup[], open: ReadonlySet<string>): FilterRow[] {
  return groups.flatMap<FilterRow>((g) => [
    { kind: 'group', groupId: g.id },
    ...(open.has(g.id) ? g.options.map((o): FilterRow => ({ kind: 'option', groupId: g.id, optionId: o.id })) : []),
  ]);
}

/** The row index after an arrow / Home / End key (clamped, no wrap); null = the key is not navigation. */
export function nextRowIndex(key: string, index: number, count: number): number | null {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowDown':
      return Math.min(index + 1, count - 1);
    case 'ArrowUp':
      return Math.max(index - 1, 0);
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** The sort select's options: the built-in orders plus "Sort: <field name>" per live sortable custom field. */
export function sortOptions(fields: readonly CustomField[] | undefined): { value: TaskPageSort; label: string }[] {
  const sortable = (fields ?? [])
    .filter((f) => !f.archivedAt && isSortableFieldType(f.type))
    .sort((a, b) => a.position - b.position);
  return [
    { value: 'position', label: 'Sort: board order' },
    { value: 'priority', label: 'Sort: priority' },
    { value: 'due', label: 'Sort: due date' },
    ...sortable.map((f) => ({ value: fieldRef(f.id) as TaskPageSort, label: `Sort: ${f.name}` })),
  ];
}
