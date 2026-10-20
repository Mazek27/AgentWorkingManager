// Dependency-free 5-field cron expressions (CONTRACT "Recurring tasks"): parse once, then list the next runs in an
// IANA time zone through Intl. Shared, so the server validates / schedules and the UI previews with the same code.

/** A cron expression that does not parse (or never fires, via `cronProblem`). */
export class CronParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronParseError';
  }
}

/**
 * A parsed expression: the allowed values of each field, sorted and de-duplicated (`daysOfWeek` 0-6, Sunday = 0).
 * When both day fields are restricted (neither starts with `*`) a day matches either of them (Vixie cron),
 * otherwise both.
 */
export interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

/** `@` shortcuts and the 5-field expression each stands for. */
export const CRON_MACROS: Readonly<Record<string, string>> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

/** How far ahead `nextCronRuns` looks for a match (covers the 8-year leap-day gap around 2100). */
export const CRON_HORIZON_YEARS = 10;

interface Field {
  name: string;
  min: number;
  max: number;
  /** Three-letter names (case-insensitive) mapped to `min + index`. */
  names?: readonly string[];
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const;
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

const FIELDS: readonly Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES },
  // 7 is Sunday too (folded to 0 after expansion).
  { name: 'day of week', min: 0, max: 7, names: DAY_NAMES },
];

const DIGITS = /^\d+$/;

function parseValue(token: string, field: Field, fail: (detail: string) => never): number {
  if (DIGITS.test(token)) {
    const n = Number(token);
    if (n < field.min || n > field.max) fail(`${field.name} value ${n} is out of range ${field.min}-${field.max}`);
    return n;
  }
  const i = field.names?.indexOf(token.toLowerCase()) ?? -1;
  if (i < 0) fail(`"${token}" is not a valid ${field.name}`);
  return field.min + i;
}

function parseField(text: string, field: Field, fail: (detail: string) => never): number[] {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    if (part === '') fail(`empty list item in the ${field.name} field`);
    const [base, stepText, extra] = part.split('/');
    if (extra !== undefined || base === '') fail(`"${part}" is not a valid ${field.name}`);
    let step = 1;
    if (stepText !== undefined) {
      if (!DIGITS.test(stepText) || Number(stepText) === 0)
        fail(`invalid step "${stepText}" in the ${field.name} field`);
      step = Number(stepText);
    }
    let lo: number;
    let hi: number;
    if (base === '*') {
      lo = field.min;
      hi = field.max;
    } else if (base.includes('-')) {
      const bounds = base.split('-');
      if (bounds.length !== 2 || bounds[0] === '' || bounds[1] === '') fail(`"${part}" is not a valid ${field.name}`);
      lo = parseValue(bounds[0], field, fail);
      hi = parseValue(bounds[1], field, fail);
      if (lo > hi) fail(`invalid range ${base} in the ${field.name} field`);
    } else {
      lo = parseValue(base, field, fail);
      // `a/n` runs from a to the end of the field.
      hi = stepText === undefined ? lo : field.max;
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Parses `minute hour day-of-month month day-of-week` (Vixie cron syntax: `*`, `5`, `1-5`, `*\/15`, `1-30/10`, `5/15`,
 * lists `1,15`; month / weekday names `jan`..`dec`, `sun`..`sat`; weekday 7 = Sunday) or a macro (`@hourly`,
 * `@daily` / `@midnight`, `@weekly`, `@monthly`, `@yearly` / `@annually`). Throws CronParseError.
 */
export function parseCron(expression: string): CronSpec {
  const source = expression.trim();
  const fail = (detail: string): never => {
    throw new CronParseError(`Invalid cron "${source}": ${detail}`);
  };
  let text = source;
  if (text.startsWith('@')) {
    const macro = CRON_MACROS[text.toLowerCase()];
    if (!macro) fail(`unknown macro "${text}" (use ${Object.keys(CRON_MACROS).join(', ')})`);
    text = macro!;
  }
  const parts = text === '' ? [] : text.split(/\s+/);
  if (parts.length !== 5) fail(`expected 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`);
  const [minutes, hours, daysOfMonth, months, rawDays] = parts.map((p, i) => parseField(p, FIELDS[i], fail));
  const daysOfWeek = [...new Set(rawDays.map((d) => d % 7))].sort((a, b) => a - b);
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: !parts[2].startsWith('*'),
    dowRestricted: !parts[4].startsWith('*'),
  };
}

/** True for a time zone name Intl knows (`UTC`, `Europe/Warsaw`). */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The standard spelling of a valid time zone name, as Intl resolves it (`europe/warsaw` -> `Europe/Warsaw`,
 * `utc` / `Etc/UTC` -> `UTC`). An unknown name is returned trimmed (validate with `isValidTimeZone` first).
 */
export function canonicalTimeZone(timeZone: string): string {
  const name = timeZone.trim();
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return name;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The wall-clock time of `instant` in the zone, as epoch ms of the same fields read as UTC. */
function wallMs(instant: number, timeZone: string): number {
  if (timeZone === 'UTC') return instant;
  const p: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The instant of a wall-clock time (fields as UTC epoch ms) in the zone. A time repeated by a backward shift resolves
 * to its first occurrence; a time skipped by a forward shift to the same distance after the shift (02:30 in a
 * 02:00 -> 03:00 gap -> 03:30), like Temporal's "compatible" disambiguation.
 */
function instantOf(wall: number, timeZone: string): number {
  if (timeZone === 'UTC') return wall;
  const before = wallMs(wall - DAY_MS, timeZone) - (wall - DAY_MS);
  const after = wallMs(wall + DAY_MS, timeZone) - (wall + DAY_MS);
  const exact = [wall - before, wall - after].filter((t) => wallMs(t, timeZone) === wall);
  return exact.length > 0 ? Math.min(...exact) : wall - before;
}

const flags = (values: number[], size: number): boolean[] => {
  const out = new Array<boolean>(size).fill(false);
  for (const v of values) out[v] = true;
  return out;
};

/**
 * `nextAfter` for an expression whose hour field covers every hour (`*`, e.g. every 15 minutes or `@hourly`): it fires by
 * elapsed time, so the walk goes over instants instead of wall-clock times. An hour repeated by fall-back runs in
 * both passes (each real hour gets its runs); an hour skipped by spring-forward has no runs.
 */
function nextAfterEveryHour(spec: CronSpec, from: number, timeZone: string): number | null {
  const minuteOk = flags(spec.minutes, 60);
  const domOk = flags(spec.daysOfMonth, 32);
  const monthOk = flags(spec.months, 13);
  const dowOk = flags(spec.daysOfWeek, 7);
  const either = spec.domRestricted && spec.dowRestricted;
  const limit = from + CRON_HORIZON_YEARS * 366 * DAY_MS;
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  while (t <= limit) {
    const c = new Date(wallMs(t, timeZone));
    const y = c.getUTCFullYear();
    const m = c.getUTCMonth();
    const d = c.getUTCDate();
    let next: number;
    if (!monthOk[m + 1]) {
      next = instantOf(Date.UTC(y, m + 1, 1), timeZone);
    } else if (!(either ? domOk[d] || dowOk[c.getUTCDay()] : domOk[d] && dowOk[c.getUTCDay()])) {
      next = instantOf(Date.UTC(y, m, d + 1), timeZone);
    } else {
      const minute = c.getUTCMinutes();
      if (minuteOk[minute]) return t;
      let ahead = 1;
      while (minute + ahead < 60 && !minuteOk[minute + ahead]) ahead++;
      next = t + ahead * 60_000;
    }
    // Always move forward (a jump to the next wall day / month never lands before `t`; guard anyway).
    t = next > t ? next : t + 60_000;
  }
  return null;
}

/** The first run strictly after `from` (whole minutes), or null when none within CRON_HORIZON_YEARS. */
function nextAfter(spec: CronSpec, from: number, timeZone: string): number | null {
  if (spec.hours.length === 24 && timeZone !== 'UTC') return nextAfterEveryHour(spec, from, timeZone);
  const minuteOk = flags(spec.minutes, 60);
  const hourOk = flags(spec.hours, 24);
  const domOk = flags(spec.daysOfMonth, 32);
  const monthOk = flags(spec.months, 13);
  const dowOk = flags(spec.daysOfWeek, 7);
  const either = spec.domRestricted && spec.dowRestricted;
  const start = new Date(wallMs(from, timeZone));
  const limit = Date.UTC(start.getUTCFullYear() + CRON_HORIZON_YEARS, start.getUTCMonth(), start.getUTCDate());
  // Wall-clock fields walked as UTC; the next whole minute after `from`'s wall time.
  let t = Date.UTC(
    start.getUTCFullYear(),
    start.getUTCMonth(),
    start.getUTCDate(),
    start.getUTCHours(),
    start.getUTCMinutes() + 1,
  );
  while (t <= limit) {
    const c = new Date(t);
    const y = c.getUTCFullYear();
    const m = c.getUTCMonth();
    const d = c.getUTCDate();
    const h = c.getUTCHours();
    if (!monthOk[m + 1]) {
      t = Date.UTC(y, m + 1, 1);
      continue;
    }
    const dayOk = either ? domOk[d] || dowOk[c.getUTCDay()] : domOk[d] && dowOk[c.getUTCDay()];
    if (!dayOk) {
      t = Date.UTC(y, m, d + 1);
      continue;
    }
    if (!hourOk[h]) {
      t = Date.UTC(y, m, d, h + 1);
      continue;
    }
    if (!minuteOk[c.getUTCMinutes()]) {
      t += 60_000;
      continue;
    }
    // A repeated wall time already run (its first occurrence is not after `from`) is skipped.
    const instant = instantOf(t, timeZone);
    if (instant > from) return instant;
    t += 60_000;
  }
  return null;
}

/**
 * The next `n` run times strictly after `from`, with the fields read as wall-clock time in `timeZone` (IANA name,
 * default UTC). Fewer (or none) when the expression has no more matches within CRON_HORIZON_YEARS. Throws
 * CronParseError for a bad expression and RangeError for an unknown time zone.
 */
export function nextCronRuns(cron: string | CronSpec, from: Date, n: number, timeZone: string = 'UTC'): Date[] {
  const spec = typeof cron === 'string' ? parseCron(cron) : cron;
  if (!isValidTimeZone(timeZone)) throw new RangeError(`Unknown time zone: ${timeZone}`);
  const out: Date[] = [];
  let cursor = from.getTime();
  while (out.length < n) {
    const next = nextAfter(spec, cursor, timeZone);
    if (next === null) break;
    out.push(new Date(next));
    cursor = next;
  }
  return out;
}

/** The first run strictly after `from`, or null when it never fires again. */
export function nextCronRun(cron: string | CronSpec, from: Date, timeZone: string = 'UTC'): Date | null {
  return nextCronRuns(cron, from, 1, timeZone)[0] ?? null;
}

/** Why the expression is unusable (syntax, or it never fires), or null when it is fine. */
export function cronProblem(expression: string): string | null {
  let spec: CronSpec;
  try {
    spec = parseCron(expression);
  } catch (err) {
    if (err instanceof CronParseError) return err.message;
    throw err;
  }
  if (nextCronRun(spec, new Date()) === null) return `Invalid cron "${expression.trim()}": never fires (no such date)`;
  return null;
}

/** The calendar date `YYYY-MM-DD` of `at` in the zone. */
export function zonedDate(at: Date, timeZone: string): string {
  return new Date(wallMs(at.getTime(), timeZone)).toISOString().slice(0, 10);
}
