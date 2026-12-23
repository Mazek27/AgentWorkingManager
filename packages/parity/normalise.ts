// Makes two runs comparable: ids become <id:N> (numbered by first appearance), timestamps <ts>, secrets <secret>.
// Object keys are sorted (serde and JSON.stringify order differ); array order is kept (it is part of the contract)
// unless the key is listed in `unordered`.

const ID_KEY = /(^|_)id$|Id$|(^|_)ids$|Ids$/;
const ID_VALUE = /^[A-Za-z0-9_-]{8,40}$/;
const SECRET_KEY = /(token|secret|credential|hash|password)$/i;
const TS_VALUE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})/g;
const TS_KEY = /(_at|At|Until|Since)$/;
const DEFAULT_VOLATILE = ['instanceId', 'uptime', 'uptimeSec', 'startedAt', 'pid', 'durationMs', 'seq', 'daysLeft'];
// Date-only strings derived from "now" (changelog days, throughput buckets, week starts) move with the day the run
// happens on: any date from 150 days back to 14 ahead becomes <recent-date>. Fixed fixture dates (2000, 2030, 2099) stay.
const DATE_ONLY = /\d{4}-\d{2}-\d{2}/g;
const recentDate = (m: string): string => {
  const days = (Date.parse(`${m}T00:00:00Z`) - Date.now()) / 86_400_000;
  return days > -150 && days < 14 ? '<recent-date>' : m;
};

export interface NormaliseOptions {
  /** Extra keys whose value is replaced by <volatile>. */
  volatile?: string[];
  /** Keys whose array value is sorted after normalising (order the server does not promise). */
  unordered?: string[];
}

export class Normaliser {
  private ids = new Map<string, string>();
  private pattern: RegExp | null = null;
  constructor(private opts: NormaliseOptions = {}) {}

  /** Register the ids found in a value (call on each response, in call order, so numbering is stable). */
  learn(value: unknown, key = ''): void {
    if (Array.isArray(value)) {
      for (const v of value) this.learn(v, key);
    } else if (value && typeof value === 'object') {
      for (const k of Object.keys(value).sort()) this.learn((value as Record<string, unknown>)[k], k);
    } else if (typeof value === 'string' && ID_KEY.test(key) && ID_VALUE.test(value) && !this.ids.has(value)) {
      this.ids.set(value, `<id:${this.ids.size + 1}>`);
      this.pattern = null;
    }
  }

  private replaceIds(s: string): string {
    if (this.ids.size === 0) return s;
    // The CSV export guards a cell that starts with `-` with a `'`, which a random id sometimes does: drop it with the id.
    // Only at a cell start, and not for a quoted id ('-abc' in a message).
    this.pattern ??= new RegExp(
      `(?:(?<=^|[,\\n"])'(?=-[\\w-]+(?![\\w'-])))?(?:${[...this.ids.keys()]
        .sort((a, b) => b.length - a.length)
        .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|')})`,
      'g',
    );
    return s.replace(this.pattern, (m) => this.ids.get(m.replace(/^'/, '')) ?? m);
  }

  apply(value: unknown, key = ''): unknown {
    const volatile = new Set([...DEFAULT_VOLATILE, ...(this.opts.volatile ?? [])]);
    if (volatile.has(key) && value !== null && value !== undefined) return '<volatile>';
    if (Array.isArray(value)) {
      const out = value.map((v) => this.apply(v, key));
      return this.opts.unordered?.includes(key)
        ? out.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
        : out;
    }
    if (value && typeof value === 'object') {
      const o = value as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, this.apply(o[k], k)]),
      );
    }
    if (typeof value === 'string') {
      if (SECRET_KEY.test(key)) return '<secret>';
      return this.replaceIds(value)
        .replace(TS_VALUE, '<ts>')
        .replace(DATE_ONLY, recentDate)
        .replace(/"daysLeft":-?\d+/g, '"daysLeft":<volatile>');
    }
    if (typeof value === 'number' && TS_KEY.test(key)) return '<ts>';
    return value;
  }
}
