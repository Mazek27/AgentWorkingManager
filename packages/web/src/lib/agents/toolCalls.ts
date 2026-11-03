import { formatDuration } from '@/lib/motion';

/** Status of one tool call card: the server's `ok` / `error`, plus `running` for a call still in flight. */
export type ToolCallCardStatus = 'running' | 'ok' | 'error';

export interface ToolCallLike {
  status: ToolCallCardStatus;
  /** Duration in ms; null = unknown. */
  ms: number | null;
}

export interface ToolCallTotals {
  count: number;
  failed: number;
  running: boolean;
  /** Sum of the known durations; null when none is known. */
  totalMs: number | null;
}

/** Count, failures, running state and total duration of a list of calls. */
export function toolCallTotals(calls: readonly ToolCallLike[]): ToolCallTotals {
  let failed = 0;
  let running = false;
  let total = 0;
  let known = false;
  for (const c of calls) {
    if (c.status === 'error') failed++;
    if (c.status === 'running') running = true;
    if (typeof c.ms === 'number' && Number.isFinite(c.ms)) {
      total += c.ms;
      known = true;
    }
  }
  return { count: calls.length, failed, running, totalMs: known ? total : null };
}

/** `1 tool` / `3 tools`. */
const tools = (n: number) => `${n} ${n === 1 ? 'tool' : 'tools'}`;

/**
 * Group header text: `Used 3 tools · 2 failed · 2.4s` (failures and time only when there are some), or
 * `Using tools…` while one is running.
 */
export function toolCallGroupLabel(totals: ToolCallTotals): string {
  if (totals.running) return 'Using tools…';
  const parts = [`Used ${tools(totals.count)}`];
  if (totals.failed > 0) parts.push(`${totals.failed} failed`);
  if (totals.totalMs !== null) parts.push(formatDuration(totals.totalMs));
  return parts.join(' · ');
}

/** The status text of a finished call: the duration (`1.2s`), `done` without one, or `Failed`. */
export function toolCallStatusText(status: ToolCallCardStatus, ms: number | null): string {
  if (status === 'error') return 'Failed';
  if (status === 'running') return '';
  return ms === null ? 'done' : formatDuration(ms);
}

/** Display name of a tool: MCP tools `mcp__<server>__<tool>` shown as `<tool>` (the server goes into the summary). */
export function toolDisplayName(tool: string): string {
  const m = /^mcp__.+?__(.+)$/.exec(tool);
  return m?.[1] ?? tool;
}
