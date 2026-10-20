import { type Effort, formatMinutes, type SubtaskModel } from '@awm/shared';
import { absoluteTime } from '@/lib/format';
import { modelTier } from '@/lib/tasks/models';

// Subtask effort (CONTRACT "Subtask effort"): measured seconds and tokens, as short labels.

/** Seconds as `45s`, `12m`, `1h 05m` (whole units, rounded down). */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
}

/** One decimal, without a trailing `.0`. */
const oneDecimal = (n: number) => (Math.round(n * 10) / 10).toString();

/** Token count as `950`, `1.5k`, `34k`, `1.2M`. */
export function formatTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 1000) return String(v);
  if (v < 10_000) return `${oneDecimal(v / 1000)}k`;
  if (Math.round(v / 1000) < 1000) return `${Math.round(v / 1000)}k`;
  if (v < 10_000_000) return `${oneDecimal(v / 1_000_000)}M`;
  return `${Math.round(v / 1_000_000)}M`;
}

/** USD as `$0.0123` under $1 (`$0.00` for zero), `$12.34` from $1 up. */
export function formatUsd(n: number): string {
  const v = Math.max(0, n);
  if (v === 0) return '$0.00';
  if (v < 1) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

/** Whether the measurement has any token count (unknown when the transcript was missing). */
export const hasTokens = (e: Pick<Effort, 'inputTokens' | 'outputTokens' | 'cacheReadTokens'>): boolean =>
  e.inputTokens !== undefined || e.outputTokens !== undefined || e.cacheReadTokens !== undefined;

/**
 * Measured time in the compact form of the estimate chip (`formatMinutes`: `45s`, `12m`, `2h13`, `2h`), so one subtask
 * row shows one duration format (`est M · 2h13` next to `2h13 · 342k`). Whole minutes, rounded down.
 */
export function formatEffortTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return s < 60 ? `${s}s` : formatMinutes(Math.floor(s / 60));
}

/** Chip text: `12m · 34k` (input + output tokens; cache reads only in the tooltip), or just the time. */
export function effortChipText(e: Effort): string {
  const time = formatEffortTime(e.seconds);
  return hasTokens(e) ? `${time} · ${formatTokens((e.inputTokens ?? 0) + (e.outputTokens ?? 0))}` : time;
}

/**
 * The tier a subtask actually ran on when it differs from the planned one (`opus` for a measured `claude-opus-4-1`
 * against a planned `sonnet`); null when either side is unknown or the tiers match.
 */
export function effortRanOn(
  e: Pick<Effort, 'model'>,
  plannedModel: SubtaskModel | null | undefined,
): SubtaskModel | null {
  const measured = modelTier(e.model);
  return measured && plannedModel && measured !== plannedModel ? measured : null;
}

const count = (n: number | undefined) => (n === undefined ? '?' : n.toLocaleString('en-US'));

/**
 * Chip tooltip: time, the token breakdown (or why there is none), the model when known and when it was measured, as the absolute local time
 * (`absoluteTime`, like RelativeTime's tooltip; a relative time would freeze in a tooltip string).
 */
export function effortTip(e: Effort): string {
  const tokens = hasTokens(e)
    ? `Tokens: ${count(e.inputTokens)} in · ${count(e.outputTokens)} out · ${count(e.cacheReadTokens)} cache read`
    : 'Tokens: unknown (no transcript)';
  return [
    `Time: ${formatDuration(e.seconds)} (${e.seconds.toLocaleString('en-US')} s)`,
    tokens,
    ...(e.model ? [`Model: ${e.model}`] : []),
    `Measured ${absoluteTime(e.measuredAt)}`,
  ].join('\n');
}

/** An average token count for a table cell; `-` when no entry had tokens. */
export const avgTokensText = (n: number | null): string => (n === null ? '-' : formatTokens(n));

/** A model name for a table cell; `Unknown` for null (older plugins, no transcript). */
export const modelLabel = (model: string | null): string => model ?? 'Unknown';
