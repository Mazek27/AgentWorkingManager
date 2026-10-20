/**
 * Shared value maps of the importers (plan 3.4): file values (CSV cells, Trello list names, AWM JSON fields) to AWM
 * values. Pure; every source parser uses them so a status or an estimate reads the same everywhere.
 */
import {
  ESTIMATE_MAX_MINUTES,
  ESTIMATE_SIZES,
  type Estimate,
  type EstimateSize,
  PRIORITIES,
  type Priority,
  STATUSES,
  type Status,
} from '@awm/shared';

/** Lower-case, trimmed, `_` / `-` / runs of spaces collapsed to one space: `In_Progress` -> `in progress`. */
export const normaliseValue = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');

const STATUS_SYNONYMS: Record<string, Status> = {};
for (const [status, words] of Object.entries({
  todo: ['to do', 'todo', 'open', 'backlog', 'new', 'ready', 'selected for development', 'reopened'],
  in_progress: [
    'in progress',
    'inprogress',
    'doing',
    'wip',
    'started',
    'active',
    'ongoing',
    'in development',
    'in dev',
  ],
  in_review: ['in review', 'review', 'reviewing', 'code review', 'qa', 'testing', 'in qa', 'in testing'],
  blocked: ['blocked', 'on hold', 'waiting', 'paused', 'stuck', 'impeded'],
  done: ['done', 'closed', 'complete', 'completed', 'resolved', 'shipped', 'finished', 'released', 'fixed'],
} satisfies Record<Status, string[]>)) {
  for (const w of words) STATUS_SYNONYMS[w] = status as Status;
}

const PRIORITY_SYNONYMS: Record<string, Priority> = {};
for (const [priority, words] of Object.entries({
  p0: ['p0', 'urgent', 'critical', 'highest', 'blocker', 'immediate'],
  p1: ['p1', 'high', 'major', 'important'],
  p2: ['p2', 'medium', 'normal', 'default', 'moderate'],
  p3: ['p3', 'low', 'lowest', 'minor', 'trivial', 'p4'],
} satisfies Record<Priority, string[]>)) {
  for (const w of words) PRIORITY_SYNONYMS[w] = priority as Priority;
}

/** `userMap` lookup, case- and spacing-insensitive. */
function fromUserMap<T>(raw: string, userMap: Record<string, T> | undefined): T | undefined {
  if (!userMap) return undefined;
  if (Object.hasOwn(userMap, raw)) return userMap[raw];
  const key = normaliseValue(raw);
  for (const [k, v] of Object.entries(userMap)) if (normaliseValue(k) === key) return v;
  return undefined;
}

/**
 * A status from a file value: `userMap` (file value -> status, case-insensitive) first, then the AWM status names,
 * then the synonyms (`to do`, `doing`, `qa`, `on hold`, `closed`, ...). null = not recognised (blank included).
 */
export function mapStatus(raw: string, userMap?: Record<string, Status>): Status | null {
  const mapped = fromUserMap(raw, userMap);
  if (mapped !== undefined) return mapped;
  const v = normaliseValue(raw);
  if (v === '') return null;
  const exact = STATUSES.find((s) => s === v.replace(/ /g, '_'));
  return exact ?? STATUS_SYNONYMS[v] ?? null;
}

/**
 * A priority from a file value: `userMap` first, then `p0`..`p3` and the synonyms (Jira Highest/High/Medium/Low/Lowest,
 * urgent, critical, ...). null = not recognised (blank included).
 */
export function mapPriority(raw: string, userMap?: Record<string, Priority>): Priority | null {
  const mapped = fromUserMap(raw, userMap);
  if (mapped !== undefined) return mapped;
  const v = normaliseValue(raw);
  if (v === '') return null;
  return PRIORITIES.find((p) => p === v) ?? PRIORITY_SYNONYMS[v] ?? null;
}

const UNIT_MINUTES: Record<string, number> = { m: 1, min: 1, mins: 1, h: 60, hr: 60, hrs: 60, d: 1440, w: 7 * 1440 };

/**
 * An estimate from a file value: `S|M|L|XL` (any case), minutes as a bare number (seconds with `seconds: true`,
 * Jira's `Original Estimate`), or durations such as `30m`, `2h`, `1.5h`, `1d` (= 24 h, like XL), `1h 30m`.
 * Returns null for a blank value (no estimate) and undefined when the value is not an estimate (or out of range:
 * 1 minute to ESTIMATE_MAX_MINUTES).
 */
export function parseEstimate(raw: string, opts: { seconds?: boolean } = {}): Estimate | null | undefined {
  const v = raw.trim();
  if (v === '') return null;
  const size = ESTIMATE_SIZES.find((s) => s === v.toUpperCase()) as EstimateSize | undefined;
  if (size) return size;
  let minutes: number;
  if (/^\d+(\.\d+)?$/.test(v)) {
    const n = Number(v);
    minutes = opts.seconds ? n / 60 : n;
  } else {
    const parts = [...v.toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)];
    const rest = v
      .toLowerCase()
      .replace(/(\d+(?:\.\d+)?)\s*([a-z]+)/g, '')
      .trim();
    if (parts.length === 0 || rest !== '') return undefined;
    minutes = 0;
    for (const [, n, unit] of parts) {
      const factor = UNIT_MINUTES[unit!];
      if (factor === undefined) return undefined;
      minutes += Number(n) * factor;
    }
  }
  const rounded = Math.round(minutes);
  if (!Number.isFinite(rounded) || rounded < 1 || rounded > ESTIMATE_MAX_MINUTES) return undefined;
  return rounded;
}

const TRUE_VALUES = new Set(['true', 'yes', 'y', '1', 'x']);
const FALSE_VALUES = new Set(['false', 'no', 'n', '0', '']);

/** `true|yes|y|1|x` -> true, `false|no|n|0` and blank -> false (any case); anything else null. */
export function parseBool(raw: string): boolean | null {
  const v = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(v)) return true;
  if (FALSE_VALUES.has(v)) return false;
  return null;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * A due date `YYYY-MM-DD` from a file value: ISO dates and date-times keep their date part, anything `Date` can read
 * (`Oct 12, 2026`) uses its local calendar day. null = blank, undefined = not a date.
 */
export function parseDateOnly(raw: string): string | null | undefined {
  const v = raw.trim();
  if (v === '') return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(v);
  if (iso) {
    const [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
      ? `${iso[1]}-${iso[2]}-${iso[3]}`
      : undefined;
  }
  const t = new Date(v);
  if (Number.isNaN(t.getTime())) return undefined;
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}`;
}

/** An ISO-8601 timestamp from a file value `Date` can read. null = blank, undefined = not a timestamp. */
export function parseTimestamp(raw: string): string | null | undefined {
  const v = raw.trim();
  if (v === '') return null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? undefined : t.toISOString();
}
