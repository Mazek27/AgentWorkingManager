/** Estimate select options and chip text (CONTRACT "Estimates and actual time"). */
import {
  ESTIMATE_SIZE_MINUTES,
  ESTIMATE_SIZES,
  type Estimate,
  estimateMinutes,
  formatEstimate,
  formatMinutes,
} from '@awm/shared';

/** A select value: `''` = none, a size, or minutes as digits. */
export const estimateValue = (e: Estimate | null): string => (e === null ? '' : String(e));

/** The estimate of a select value (inverse of `estimateValue`). */
export function parseEstimateValue(v: string): Estimate | null {
  if (v === '') return null;
  if (/^\d+$/.test(v)) return Number(v);
  return (ESTIMATE_SIZES as readonly string[]).includes(v) ? (v as Estimate) : null;
}

/** Options: None, the sizes (`S ~30m`), and the current minutes estimate when it is one. */
export function estimateOptions(current: Estimate | null): { value: string; label: string; textValue: string }[] {
  const options = [
    { value: '', label: 'None', textValue: 'None' },
    ...ESTIMATE_SIZES.map((s) => ({
      value: s,
      label: `${s} ~${formatMinutes(ESTIMATE_SIZE_MINUTES[s])}`,
      textValue: s,
    })),
  ];
  if (typeof current === 'number')
    options.push({ value: String(current), label: formatMinutes(current), textValue: formatMinutes(current) });
  return options;
}

/** Over the estimate by more than this factor: the chip turns amber. */
export const ESTIMATE_OVERRUN = 1.25;

/** Chip of an estimated task / subtask: `est S · 2h12` (`est S` without an actual time) and whether it overran. */
export function estimateChip(
  estimate: Estimate,
  actualMinutes: number | null,
): { text: string; over: boolean; tip: string } {
  const est = formatEstimate(estimate);
  const minutes = estimateMinutes(estimate);
  if (actualMinutes === null)
    return { text: `est ${est}`, over: false, tip: `Estimate ${est} (${formatMinutes(minutes)}), no time spent yet` };
  const over = actualMinutes > minutes * ESTIMATE_OVERRUN;
  const ratio = minutes > 0 ? (actualMinutes / minutes).toFixed(2) : '–';
  return {
    text: `est ${est} · ${formatMinutes(actualMinutes)}`,
    over,
    tip: `Estimate ${est} (${formatMinutes(minutes)}), actual ${formatMinutes(actualMinutes)} (${ratio}× the estimate)`,
  };
}
