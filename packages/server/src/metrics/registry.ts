/** Content type of the Prometheus text exposition format 0.0.4. */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export type Labels = Record<string, string>;
export interface Sample {
  value: number;
  labels?: Labels;
}

const escapeLabel = (v: string): string => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const escapeHelp = (v: string): string => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

const fmtNum = (n: number): string => {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  return String(n);
};

function fmtLabels(labels?: Labels, extra?: Labels): string {
  const all = { ...labels, ...extra };
  const keys = Object.keys(all);
  if (keys.length === 0) return '';
  return `{${keys.map((k) => `${k}="${escapeLabel(String(all[k]))}"`).join(',')}}`;
}

interface Metric {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram';
  /** Lines after HELP / TYPE; may throw (the metric is then skipped). */
  lines(): string[];
}

export interface Counter {
  inc(labels?: Labels, by?: number): void;
}
export interface Gauge {
  set(value: number, labels?: Labels): void;
}
export interface Histogram {
  observe(value: number, labels?: Labels): void;
}

const labelKey = (labels?: Labels): string =>
  JSON.stringify(Object.entries(labels ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));

export class MetricsRegistry {
  private readonly metrics: Metric[] = [];

  private add(m: Metric): void {
    if (this.metrics.some((x) => x.name === m.name)) throw new Error(`metric ${m.name} already registered`);
    this.metrics.push(m);
  }

  counter(name: string, help: string): Counter {
    const values = new Map<string, { labels?: Labels; value: number }>();
    this.add({
      name,
      help,
      type: 'counter',
      lines: () => [...values.values()].map((s) => `${name}${fmtLabels(s.labels)} ${fmtNum(s.value)}`),
    });
    return {
      inc(labels, by = 1) {
        const k = labelKey(labels);
        const cur = values.get(k);
        if (cur) cur.value += by;
        else values.set(k, { ...(labels ? { labels } : {}), value: by });
      },
    };
  }

  /** A gauge set by hand, or evaluated at render time through `collect` (one value or labelled samples). */
  gauge(name: string, help: string, collect?: () => number | Sample[]): Gauge {
    const values = new Map<string, { labels?: Labels; value: number }>();
    this.add({
      name,
      help,
      type: 'gauge',
      lines: () => {
        let samples: Sample[];
        if (collect) {
          const r = collect();
          samples = typeof r === 'number' ? [{ value: r }] : r;
        } else samples = [...values.values()];
        return samples.map((s) => `${name}${fmtLabels(s.labels)} ${fmtNum(s.value)}`);
      },
    });
    return {
      set(value, labels) {
        values.set(labelKey(labels), { ...(labels ? { labels } : {}), value });
      },
    };
  }

  histogram(name: string, help: string, buckets: number[]): Histogram {
    const bounds = [...buckets].sort((a, b) => a - b);
    const series = new Map<string, { labels?: Labels; counts: number[]; sum: number; count: number }>();
    this.add({
      name,
      help,
      type: 'histogram',
      lines: () => {
        const out: string[] = [];
        for (const s of series.values()) {
          let cum = 0;
          bounds.forEach((b, i) => {
            cum += s.counts[i] ?? 0;
            out.push(`${name}_bucket${fmtLabels(s.labels, { le: fmtNum(b) })} ${cum}`);
          });
          out.push(`${name}_bucket${fmtLabels(s.labels, { le: '+Inf' })} ${s.count}`);
          out.push(`${name}_sum${fmtLabels(s.labels)} ${fmtNum(s.sum)}`);
          out.push(`${name}_count${fmtLabels(s.labels)} ${s.count}`);
        }
        return out;
      },
    });
    return {
      observe(value, labels) {
        const k = labelKey(labels);
        let s = series.get(k);
        if (!s) {
          s = { ...(labels ? { labels } : {}), counts: bounds.map(() => 0), sum: 0, count: 0 };
          series.set(k, s);
        }
        const i = bounds.findIndex((b) => value <= b);
        if (i >= 0) s.counts[i] = (s.counts[i] ?? 0) + 1;
        s.sum += value;
        s.count += 1;
      },
    };
  }

  /** Text exposition; a metric whose collector throws is left out, the rest is kept. */
  render(): string {
    const out: string[] = [];
    for (const m of this.metrics) {
      let lines: string[];
      try {
        lines = m.lines();
      } catch {
        continue;
      }
      out.push(`# HELP ${m.name} ${escapeHelp(m.help)}`, `# TYPE ${m.name} ${m.type}`, ...lines);
    }
    return out.length ? `${out.join('\n')}\n` : '';
  }
}
