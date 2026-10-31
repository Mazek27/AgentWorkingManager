/** Pure helpers of the milestone forecast UI: risk chip text / tone and the burn-down chart geometry. */
import type { MilestoneForecast, MilestoneRisk } from '@awm/shared';
import type { BadgeTone, DotTone } from '@/lib/common/tones';

const DAY_MS = 86_400_000;
const dayIndex = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);

const RISK_LABELS: Record<MilestoneRisk, string> = { ok: 'On track', at_risk: 'At risk', late: 'Late' };
const RISK_TONES: Record<MilestoneRisk, BadgeTone> = { ok: 'green', at_risk: 'amber', late: 'red' };

const RISK_DOTS: Record<MilestoneRisk, DotTone> = { ok: 'green', at_risk: 'amber', late: 'red' };

export const riskLabel = (risk: MilestoneRisk): string => RISK_LABELS[risk];
export const riskDot = (risk: MilestoneRisk): DotTone => RISK_DOTS[risk];
export const riskTone = (risk: MilestoneRisk): BadgeTone => RISK_TONES[risk];

/** Chip tooltip: the ETA against the due date, flagged when it rests on < 3 days of data. */
export function forecastSummary(f: Pick<MilestoneForecast, 'etaDate' | 'dueDate' | 'open' | 'uncertain'>): string {
  const parts: string[] = [];
  if (f.open === 0) parts.push('Nothing open');
  else parts.push(f.etaDate ? `ETA ${f.etaDate}` : 'No ETA: nothing closed in the last days');
  if (f.dueDate) parts.push(`due ${f.dueDate}`);
  if (f.uncertain) parts.push('uncertain: less than 3 days of data');
  return parts.join(' · ');
}

/** Whether a milestone gets a risk chip: it has a due date and open work (otherwise `risk` is always `ok`). */
export const showsRisk = (f: Pick<MilestoneForecast, 'dueDate' | 'open'>): boolean => f.dueDate !== null && f.open > 0;

export interface ChartSize {
  width: number;
  height: number;
  /** left, right, top, bottom padding */
  pad: { l: number; r: number; t: number; b: number };
}

export const CHART_SIZE: ChartSize = { width: 560, height: 190, pad: { l: 32, r: 14, t: 12, b: 26 } };

export interface BurnDownGeometry {
  /** `x,y` pairs of the open-tasks line */
  open: string;
  /** `x,y` pairs of the ideal line, '' without a due date */
  ideal: string;
  /** x of the due date marker, null without a due date */
  dueX: number | null;
  /** x of the ETA marker, null when there is none or it lies past the drawn range */
  etaX: number | null;
  /** last point of the open line (the "now" dot) */
  last: { x: number; y: number };
  yMax: number;
  /** y axis ticks (value + y), 0 at the bottom */
  yTicks: Array<{ value: number; y: number }>;
  /** first / last date of the x range */
  from: string;
  to: string;
  /** x axis ticks of the intraday (30 min) chart, empty for the daily chart; `label` only on every n-th tick */
  xTicks: Array<{ x: number; label: string | null }>;
}

const STEP_LABELS = [1, 2, 4, 6, 12, 24, 48];
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** Intraday variant of the geometry: x = time from the first 30 min bucket to the end of the drawn range (UTC). */
function intradayGeometry(f: MilestoneForecast, size: ChartSize): BurnDownGeometry {
  const { width, height, pad } = size;
  const id = f.intraday!;
  const stepMs = id.stepMinutes * 60_000;
  const start = Date.parse(id.points[0]!.at);
  const end = Date.parse(id.to);
  const span = Math.max(stepMs, end - start);
  const yMax = Math.max(1, ...id.points.map((p) => p.open), ...(id.ideal ?? []).map((p) => p.open));
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const x = (ms: number) => pad.l + ((ms - start) / span) * innerW;
  const y = (value: number) => pad.t + innerH - (value / yMax) * innerH;
  const fmt = (n: number) => Math.round(n * 10) / 10;
  const line = (pts: Array<{ at: string; open: number }>) =>
    pts.map((p) => `${fmt(x(Date.parse(p.at)))},${fmt(y(p.open))}`).join(' ');
  const steps = Math.round(span / stepMs);
  const every = STEP_LABELS.find((n) => (n * innerW) / steps >= 36) ?? 48;
  const xTicks: BurnDownGeometry['xTicks'] = [];
  for (let i = 0; i <= steps; i++) {
    const ms = start + i * stepMs;
    const midnight = hhmm(ms) === '00:00';
    xTicks.push({
      x: fmt(x(ms)),
      label: i % every === 0 ? (midnight ? new Date(ms).toISOString().slice(5, 10) : hhmm(ms)) : null,
    });
  }
  const dueEnd = f.dueDate ? Date.parse(`${f.dueDate}T00:00:00Z`) + 86_400_000 : null;
  const etaEnd = f.etaDate ? Date.parse(`${f.etaDate}T00:00:00Z`) + 86_400_000 : null;
  const last = id.points[id.points.length - 1]!;
  const ticks = yMax <= 4 ? Array.from({ length: yMax + 1 }, (_, i) => i) : [0, Math.round(yMax / 2), yMax];
  return {
    open: line(id.points),
    ideal: id.ideal ? line(id.ideal) : '',
    dueX: dueEnd !== null && dueEnd >= start && dueEnd <= end ? fmt(x(dueEnd)) : null,
    etaX: etaEnd !== null && etaEnd >= start && etaEnd <= end ? fmt(x(etaEnd)) : null,
    last: { x: fmt(x(Date.parse(last.at))), y: fmt(y(last.open)) },
    yMax,
    yTicks: ticks.map((value) => ({ value, y: fmt(y(value)) })),
    from: `${id.points[0]!.at.slice(0, 16).replace('T', ' ')} UTC`,
    to: `${id.to.slice(0, 16).replace('T', ' ')} UTC`,
    xTicks,
  };
}

/**
 * Chart geometry of a forecast: x = days from the first point to `max(today, due date)`, y = open tasks scaled to
 * the data (`yMax` = the largest open / ideal value, at least 1).
 */
export function burnDownGeometry(f: MilestoneForecast, size: ChartSize = CHART_SIZE): BurnDownGeometry {
  if (f.intraday && f.intraday.points.length > 0) return intradayGeometry(f, size);
  const { width, height, pad } = size;
  const first = f.points[0]!.date;
  const lastDate = f.points[f.points.length - 1]!.date;
  const startIdx = dayIndex(first);
  const endDate = f.dueDate && f.dueDate > lastDate ? f.dueDate : lastDate;
  const span = Math.max(1, dayIndex(endDate) - startIdx);
  const yMax = Math.max(1, ...f.points.map((p) => p.open), ...(f.ideal ?? []).map((p) => p.open));
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const x = (date: string) => pad.l + ((dayIndex(date) - startIdx) / span) * innerW;
  const y = (value: number) => pad.t + innerH - (value / yMax) * innerH;
  const fmt = (n: number) => Math.round(n * 10) / 10;
  const line = (pts: Array<{ date: string; open: number }>) =>
    pts.map((p) => `${fmt(x(p.date))},${fmt(y(p.open))}`).join(' ');
  const last = f.points[f.points.length - 1]!;
  const etaInRange = f.etaDate !== null && f.etaDate >= first && f.etaDate <= endDate;
  const ticks = yMax <= 4 ? Array.from({ length: yMax + 1 }, (_, i) => i) : [0, Math.round(yMax / 2), yMax];
  return {
    open: line(f.points),
    ideal: f.ideal ? line(f.ideal) : '',
    dueX: f.dueDate && f.dueDate >= first && f.dueDate <= endDate ? fmt(x(f.dueDate)) : null,
    etaX: etaInRange ? fmt(x(f.etaDate!)) : null,
    last: { x: fmt(x(last.date)), y: fmt(y(last.open)) },
    yMax,
    yTicks: ticks.map((value) => ({ value, y: fmt(y(value)) })),
    from: first,
    to: endDate,
    xTicks: [],
  };
}
