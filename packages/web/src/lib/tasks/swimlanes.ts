/**
 * Board swimlanes (CONTRACT "Board swimlanes"): the pure part of the grouped board. `buildLanes` splits the loaded
 * board tasks into rows by agent, priority, label, milestone, sprint or a choice / boolean custom field (`field:<fieldId>`,
 * CONTRACT "Custom fields" "Sort and group by a field"; each row a full set of status columns), the id helpers
 * name the draggable cards and droppable cells, and `dropPatch` turns a drop into ONE `PATCH /api/tasks/:id` body (or
 * says why the cell refuses it).
 */
import {
  type Agent,
  type BoardGrouping,
  BoardGroupingSchema,
  type CustomField,
  fieldRef,
  fieldRefId,
  isFieldRef,
  isGroupableFieldType,
  type LabelColor,
  type Milestone,
  type MilestoneTaskCounts,
  PRIORITIES,
  type Priority,
  type Sprint,
  STATUSES,
  type Status,
  type TaskIndexEntry,
  type TaskWithCounts,
  type UpdateTaskInput,
} from '@awm/shared';
import { type BoardColumns, groupByStatus } from './board';
import { PRIORITY_STYLE } from './priority';

/** The groups that make lanes (`none` = the flat board, no lanes); `field:<fieldId>` = a choice / boolean field. */
export type LaneGroup = Exclude<BoardGrouping, 'none'>;

/** `raw` (a URL value) as a board grouping (a built-in group or `field:<fieldId>`); anything unknown is `none`. */
export function parseBoardGroup(raw: string | null | undefined): BoardGrouping {
  return BoardGroupingSchema.safeParse(raw).data ?? 'none';
}

/** Value part of the lane key for the "none" lane (Unassigned / No label / No milestone / No <field>). Ids are nanoids. */
const NONE = 'none';
/** Group part of a field lane key: `field.<fieldId>` (a `.`, so the key still splits on its only `:`). */
const FIELD_LANE = 'field.';

/** Lane values of a boolean field's Yes / No lanes. */
export const YES = 'true';
export const NO = 'false';

/**
 * Stable key of a lane: `agent:<id|none>`, `priority:p0`, `label:<id|none>`, `milestone:<id|none>`,
 * `sprint:<id|none>`, `field.<fieldId>:<optionId|true|false|none>` (null value = the Unassigned / No label / No milestone / No <field>
 * lane). Used for collapsed-lane prefs and the card / cell ids.
 */
export function laneKey(group: LaneGroup, value: string | null): string {
  const fieldId = fieldRefId(group);
  return `${fieldId === null ? group : FIELD_LANE + fieldId}:${value ?? NONE}`;
}

/** Inverse of laneKey, or null for anything else (unknown group, priority outside p0..p3 or `none`, bad field id). */
export function parseLaneKey(key: string): { group: LaneGroup; value: string | null } | null {
  const at = key.indexOf(':');
  if (at < 0) return null;
  const group = key.slice(0, at);
  const raw = key.slice(at + 1);
  if (!raw || raw.includes(':') || raw.includes('|')) return null;
  if (group === 'priority') return (PRIORITIES as readonly string[]).includes(raw) ? { group, value: raw } : null;
  if (group === 'agent' || group === 'label' || group === 'milestone' || group === 'sprint') {
    return { group, value: raw === NONE ? null : raw };
  }
  if (group.startsWith(FIELD_LANE)) {
    const ref = fieldRef(group.slice(FIELD_LANE.length));
    return isFieldRef(ref) ? { group: ref, value: raw === NONE ? null : raw } : null;
  }
  return null;
}

/** Draggable id of a card in a lane: `<laneKey>|<taskId>` (a multi-label task is one card per label lane). */
export function cardId(lane: string, taskId: string): string {
  return `${lane}|${taskId}`;
}

/** Inverse of cardId, or null when `id` is not a card id with a valid lane key. */
export function parseCardId(id: string): { laneKey: string; taskId: string } | null {
  const at = id.lastIndexOf('|');
  if (at < 0) return null;
  const lane = id.slice(0, at);
  const taskId = id.slice(at + 1);
  if (!taskId || !parseLaneKey(lane)) return null;
  return { laneKey: lane, taskId };
}

/** Droppable id of the cell of `status` in a lane: `cell:<status>:<laneKey>`. */
export function cellId(status: Status, lane: string): string {
  return `cell:${status}:${lane}`;
}

/** Inverse of cellId, or null when `id` is not a cell id (unknown status, invalid lane key). */
export function parseCellId(id: string): { status: Status; laneKey: string } | null {
  if (!id.startsWith('cell:')) return null;
  const rest = id.slice('cell:'.length);
  const at = rest.indexOf(':');
  if (at < 0) return null;
  const status = rest.slice(0, at);
  const lane = rest.slice(at + 1);
  if (!(STATUSES as readonly string[]).includes(status) || !parseLaneKey(lane)) return null;
  return { status: status as Status, laneKey: lane };
}

/** One swimlane row. */
export interface Lane {
  /** laneKey(group, value). */
  key: string;
  /**
   * Row title: agent name, `P0 Urgent`.., label name, milestone name, option name, `Yes` / `No`; `Unassigned` /
   * `No label` / `No milestone` / `Backlog` (sprint) / `No <field name>` for the null lane; `<name> (active)` /
   * `<name> (completed)` for those sprints; `Unknown agent` / `Unknown milestone` / `Unknown sprint` /
   * `Unknown option` for ids not in the passed lists (a label falls back to the name on the task).
   */
  title: string;
  /**
   * Agent / label / milestone / option id, priority (`p0`..`p3`), `true` / `false` (boolean field); null = the
   * Unassigned / No label / No milestone / No <field> lane.
   */
  value: string | null;
  /**
   * Label and choice-option lanes: the label's / option's palette colour (`LABEL_COLOR_CLASSES`). Priority chips come
   * from `PRIORITY_STYLE[value]`.
   */
  tone?: LabelColor;
  /** Task ids per status column, each in the order of `tasks` (the project order). */
  tasksByStatus: BoardColumns;
  /** Distinct tasks in the lane: over the task index when `exact`, else over the loaded tasks only. */
  count: number;
  /** `count` was taken from the task index (all pages), so it is not a lower bound. */
  exact: boolean;
}

/** The task fields lanes and drops read (a board `TaskWithCounts` fits). */
export type LaneTask = Pick<
  TaskWithCounts,
  'id' | 'status' | 'assignedAgentId' | 'priority' | 'milestoneId' | 'labels'
> &
  Partial<Pick<TaskWithCounts, 'archivedAt' | 'fields' | 'sprintId'>> & { assignedAgent?: { name: string } | null };

/** A custom field as field lanes and drops read it (`useFields` rows fit). */
export type LaneField = Pick<CustomField, 'id' | 'name' | 'type' | 'options' | 'required'> &
  Partial<Pick<CustomField, 'archivedAt' | 'position'>>;

/** A milestone as passed to buildLanes; `taskCounts` (the list endpoint's) decides whether it is open. */
export type LaneMilestone = Pick<Milestone, 'id' | 'name'> & {
  taskCounts?: Pick<MilestoneTaskCounts, 'total' | 'done'>;
};

/** A sprint as passed to buildLanes (`useSprints` rows fit). */
export type LaneSprint = Pick<Sprint, 'id' | 'name' | 'state' | 'startDate'>;

export interface LaneContext {
  /** The project's agents, in display order. */
  agents?: readonly Pick<Agent, 'id' | 'name' | 'removedAt'>[];
  /** The project's labels, in label order. */
  labels?: readonly { id: string; name: string; color: LabelColor }[];
  /** The project's milestones, in display order. */
  milestones?: readonly LaneMilestone[];
  /** The project's custom fields (field grouping: lanes, titles, colours, the `required` refusal). */
  fields?: readonly LaneField[];
  /** The project's sprints (sprint grouping: lane order, titles, the completed-sprint drop refusal). */
  sprints?: readonly LaneSprint[];
}

/** The task-index fields lane counts read (`GET /tasks/index` entries fit; `fields` is absent on older servers). */
export type LaneIndexEntry = Pick<
  TaskIndexEntry,
  'id' | 'status' | 'assignedAgentId' | 'priority' | 'milestoneId' | 'labelIds' | 'fields'
> &
  Partial<Pick<TaskIndexEntry, 'sprintId'>>;

/** The live choice / boolean field a `field:<fieldId>` grouping names, else null (built-in group, unknown, archived, other type). */
export function groupField(group: BoardGrouping, fields: readonly LaneField[] | undefined): LaneField | null {
  const id = fieldRefId(group);
  if (id === null) return null;
  const field = fields?.find((f) => f.id === id);
  return field && !field.archivedAt && isGroupableFieldType(field.type) ? field : null;
}

/** The lane value of a stored field value: the option id (choice), `true` / `false` (boolean); null = no value. */
export function fieldLaneValue(field: Pick<LaneField, 'type'>, value: unknown): string | null {
  if (field.type === 'boolean') return typeof value === 'boolean' ? (value ? YES : NO) : null;
  return typeof value === 'string' ? value : null;
}

export interface LaneOptions {
  /**
   * The project's (unfiltered) task index: lane counts become exact. The merged set is the index entries, where a
   * loaded task with the same id replaces its entry (loaded rows carry pending drops), plus loaded tasks missing
   * from the index. Lanes only the index has members for are shown (empty cells) in their normal order.
   */
  index?: readonly LaneIndexEntry[];
  /** Show the empty lanes that are drop targets (a drag is active); priority lanes are always shown. */
  keepEmpty?: boolean;
}

/**
 * Open milestone: without counts, with no tasks, or with tasks not all done. A closed milestone still gets a lane
 * while loaded tasks sit in it.
 */
export function isOpenMilestone(m: LaneMilestone): boolean {
  return !m.taskCounts || m.taskCounts.total === 0 || m.taskCounts.done < m.taskCounts.total;
}

interface LaneSpec {
  value: string | null;
  title: string;
  tone?: LabelColor;
  /** Shown even without tasks when keepEmpty. */
  droppable: boolean;
}

/**
 * The swimlanes of `group` over the loaded board `tasks` ([] for `none`). Order:
 * - agent: the passed agents (with tasks, or not removed while keepEmpty), agents only the tasks know, `Unassigned`;
 * - priority: P0..P3, always all four;
 * - label: the passed labels in label order, labels only the tasks know, `No label`; a task with several labels is in
 *   each of its label lanes;
 * - milestone: the passed milestones (with tasks, or open while keepEmpty), milestones only the tasks know,
 *   `No milestone`;
 * - sprint: the active sprint (`<name> (active)`), the planned ones by start date, then completed ones that have
 *   tasks (`<name> (completed)`, not a drop target), sprint ids only the tasks know (`Unknown sprint`), `Backlog` last;
 *   an index without `sprintId` (older server) is ignored for sprint lanes;
 * - `field:<fieldId>` (a live choice / boolean field of `ctx.fields`, else no lanes): the options in option order
 *   (tone = option colour) or `Yes` / `No`, option ids only the tasks know (`Unknown option`), `No <field name>` last
 *   (not a drop target, so not kept empty, when the field is required). An index without `fields` (older server)
 *   is ignored for field lanes (counts are then over the loaded tasks).
 * Lanes without tasks are hidden unless keepEmpty (a drag is active); priority lanes never hide. No task is dropped:
 * an id missing from the lists gets its own lane. `tasksByStatus` is always over the loaded `tasks`; `count` is over
 * the merged loaded + `opts.index` set when an index is given (`exact`), else over the loaded tasks.
 */
export function buildLanes(
  group: BoardGrouping,
  tasks: readonly LaneTask[],
  ctx: LaneContext = {},
  opts: LaneOptions = {},
): Lane[] {
  if (group === 'none') return [];
  const field = groupField(group, ctx.fields);
  if (isFieldRef(group) && !field) return [];
  const specs = new Map<string, LaneSpec>();
  const members = new Map<string, LaneTask[]>();
  // Known lanes first, in list order; unknown ones are appended as tasks reveal them; the null lane last.
  const known: LaneSpec[] = [];
  let noneTitle: string;
  if (field) {
    if (field.type === 'boolean') {
      known.push({ value: YES, title: 'Yes', droppable: true }, { value: NO, title: 'No', droppable: true });
    } else {
      for (const o of field.options) known.push({ value: o.id, title: o.name, tone: o.color, droppable: true });
    }
    noneTitle = `No ${field.name}`;
  } else if (group === 'agent') {
    for (const a of ctx.agents ?? []) known.push({ value: a.id, title: a.name, droppable: a.removedAt === null });
    noneTitle = 'Unassigned';
  } else if (group === 'priority') {
    for (const p of PRIORITIES) {
      const { short, label } = PRIORITY_STYLE[p];
      known.push({ value: p, title: `${short} ${label}`, droppable: true });
    }
    noneTitle = '';
  } else if (group === 'label') {
    for (const l of ctx.labels ?? []) known.push({ value: l.id, title: l.name, tone: l.color, droppable: true });
    noneTitle = 'No label';
  } else if (group === 'sprint') {
    const sprints = ctx.sprints ?? [];
    const byStart = (a: LaneSprint, b: LaneSprint) => a.startDate.localeCompare(b.startDate);
    for (const sp of sprints.filter((x) => x.state === 'active').sort(byStart)) {
      known.push({ value: sp.id, title: `${sp.name} (active)`, droppable: true });
    }
    for (const sp of sprints.filter((x) => x.state === 'planned').sort(byStart)) {
      known.push({ value: sp.id, title: sp.name, droppable: true });
    }
    for (const sp of sprints.filter((x) => x.state === 'completed').sort(byStart)) {
      known.push({ value: sp.id, title: `${sp.name} (completed)`, droppable: false });
    }
    noneTitle = 'Backlog';
  } else {
    for (const m of ctx.milestones ?? []) known.push({ value: m.id, title: m.name, droppable: isOpenMilestone(m) });
    noneTitle = 'No milestone';
  }
  for (const s of known) specs.set(laneKey(group, s.value), s);
  const noneKey = laneKey(group, null);
  const noneSpec: LaneSpec = { value: null, title: noneTitle, droppable: !field?.required };
  // Lanes the lists do not know get the fallback title (never dropped); the null lane is noneSpec.
  const add = (value: string | null, task: LaneTask, fallback: () => Omit<LaneSpec, 'value' | 'droppable'>) => {
    const key = laneKey(group, value);
    if (!specs.has(key)) specs.set(key, value === null ? noneSpec : { value, droppable: false, ...fallback() });
    const list = members.get(key) ?? [];
    if (list.at(-1) !== task) list.push(task);
    members.set(key, list);
  };

  for (const t of tasks) {
    if (field) {
      add(fieldLaneValue(field, t.fields?.[field.id]), t, () => ({ title: 'Unknown option' }));
    } else if (group === 'agent') {
      add(t.assignedAgentId, t, () => ({ title: t.assignedAgent?.name ?? 'Unknown agent' }));
    } else if (group === 'priority') {
      add(t.priority, t, () => ({ title: t.priority }));
    } else if (group === 'milestone') {
      add(t.milestoneId, t, () => ({ title: 'Unknown milestone' }));
    } else if (group === 'sprint') {
      add(t.sprintId ?? null, t, () => ({ title: 'Unknown sprint' }));
    } else if (t.labels.length === 0) {
      add(null, t, () => noneSpec);
    } else {
      for (const l of t.labels) add(l.id, t, () => ({ title: l.name, tone: l.color }));
    }
  }

  // Exact counts: index entries the loaded tasks do not override, per lane (a multi-label entry is in each label lane).
  const extra = new Map<string, number>();
  const index =
    (field && opts.index?.some((e) => e.fields === undefined)) ||
    (group === 'sprint' && opts.index?.some((e) => e.sprintId === undefined))
      ? undefined
      : opts.index;
  if (index) {
    const loaded = new Set(tasks.map((t) => t.id));
    const bump = (value: string | null, title: string, tone?: LabelColor) => {
      const key = laneKey(group, value);
      if (!specs.has(key))
        specs.set(key, value === null ? noneSpec : { value, droppable: false, title, ...(tone ? { tone } : {}) });
      extra.set(key, (extra.get(key) ?? 0) + 1);
    };
    for (const e of index) {
      if (loaded.has(e.id)) continue;
      if (field) {
        bump(fieldLaneValue(field, e.fields?.[field.id]), 'Unknown option');
      } else if (group === 'agent') {
        bump(e.assignedAgentId, 'Unknown agent');
      } else if (group === 'priority') {
        bump(e.priority, e.priority);
      } else if (group === 'milestone') {
        bump(e.milestoneId, 'Unknown milestone');
      } else if (group === 'sprint') {
        bump(e.sprintId ?? null, 'Unknown sprint');
      } else if (e.labelIds.length === 0) {
        bump(null, '');
      } else {
        for (const id of new Set(e.labelIds)) bump(id, 'Unknown label');
      }
    }
  }

  const ordered = [...specs.entries()].filter(([k]) => k !== noneKey);
  if (group !== 'priority') ordered.push([noneKey, noneSpec]);

  const lanes: Lane[] = [];
  for (const [key, spec] of ordered) {
    const list = members.get(key) ?? [];
    const more = extra.get(key) ?? 0;
    const show = list.length > 0 || more > 0 || group === 'priority' || (opts.keepEmpty === true && spec.droppable);
    if (!show) continue;
    const lane: Lane = {
      key,
      title: spec.title,
      value: spec.value,
      tasksByStatus: groupByStatus(list),
      count: list.length + more,
      exact: index !== undefined,
    };
    if (spec.tone) lane.tone = spec.tone;
    lanes.push(lane);
  }
  return lanes;
}

/** A drop as a PATCH body, a refusal (the cell is not droppable; the reason is announced), or null (nothing to do). */
export type DropResult = { patch: UpdateTaskInput } | { refuse: string } | null;

/** Refusal of the Unassigned x In progress cell. */
export const NEEDS_AGENT = 'An in-progress task needs an agent';
/** Refusal of every cell for an archived card (archived cards are not draggable). */
export const ARCHIVED_REFUSAL = 'Archived tasks cannot be moved';
/** Refusal of the No <field> row of a required field (a drop from another row would clear the value). */
export const requiredRefusal = (field: Pick<LaneField, 'name'>) => `${field.name} is required`;
/** Refusal of a drop into a lane of a completed sprint (the server answers 409). */
export const completedSprintRefusal = (sprint: Pick<LaneSprint, 'name'>) => `Sprint ${sprint.name} is completed`;

/**
 * The PATCH for dropping `task` from the lane with `fromValue` into the cell (`toValue` lane, `toStatus` column):
 * - same lane and status: null; an archived task: refused;
 * - agent: `assignedAgentId` = toValue (Unassigned = null); any drop into Unassigned x In progress is refused
 *   (NEEDS_AGENT), only the target status counts;
 * - priority: `priority`; milestone: `milestoneId` (No milestone = null); sprint: `sprintId` (Backlog = null); a drop
 *   from another lane into a completed (or unknown) sprint is refused (a status move inside it is kept);
 * - label: `labelIds` = task labels - fromValue + toValue (from No label it adds toValue, into No label it removes
 *   fromValue, so the card stays in its other label lanes);
 * - `field:<fieldId>` (a live choice / boolean field of `ctx.fields`, else refused): `fieldValues: {<fieldId>:
 *   option id | true | false | null}` (null = the No <field> lane); a drop from another lane into the No <field> lane
 *   of a required field is refused (`<name> is required`; a status move inside that lane clears nothing and is kept);
 * - `status` is in the patch only when it changes; the same lane with another status is a status-only patch.
 */
export function dropPatch(
  group: BoardGrouping,
  task: LaneTask,
  fromValue: string | null,
  toValue: string | null,
  toStatus: Status,
  ctx: Pick<LaneContext, 'fields' | 'sprints'> = {},
): DropResult {
  if (group === 'none') return null;
  const sameLane = fromValue === toValue;
  const statusChanges = toStatus !== task.status;
  if (sameLane && !statusChanges) return null;
  if (task.archivedAt) return { refuse: ARCHIVED_REFUSAL };
  if (group === 'agent' && toValue === null && toStatus === 'in_progress') return { refuse: NEEDS_AGENT };
  const field = groupField(group, ctx.fields);
  if (isFieldRef(group)) {
    if (!field) return { refuse: 'Unknown field' };
    if (!sameLane && toValue === null && field.required) return { refuse: requiredRefusal(field) };
  }

  if (group === 'sprint' && !sameLane && toValue !== null) {
    const sprint = ctx.sprints?.find((x) => x.id === toValue);
    if (!sprint) return { refuse: 'Unknown sprint' };
    if (sprint.state === 'completed') return { refuse: completedSprintRefusal(sprint) };
  }

  const patch: UpdateTaskInput = {};
  if (statusChanges) patch.status = toStatus;
  if (!sameLane) {
    if (field) {
      let value: string | boolean | null = toValue;
      if (toValue !== null && field.type === 'boolean') {
        if (toValue !== YES && toValue !== NO) return { refuse: 'Unknown value' };
        value = toValue === YES;
      } else if (toValue !== null && !field.options.some((o) => o.id === toValue)) {
        return { refuse: 'Unknown option' };
      }
      patch.fieldValues = { [field.id]: value };
    } else if (group === 'agent') patch.assignedAgentId = toValue;
    else if (group === 'milestone') patch.milestoneId = toValue;
    else if (group === 'sprint') patch.sprintId = toValue;
    else if (group === 'priority') {
      if (!(PRIORITIES as readonly string[]).includes(toValue ?? '')) return { refuse: 'Unknown priority' };
      patch.priority = toValue as Priority;
    } else {
      const ids = task.labels.map((l) => l.id).filter((id) => id !== fromValue);
      if (toValue !== null && !ids.includes(toValue)) ids.push(toValue);
      patch.labelIds = ids;
    }
  }
  return { patch };
}
