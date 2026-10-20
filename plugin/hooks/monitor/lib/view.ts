// Pure row building for the AWM monitor pane ("The drawing" in
// docs/superpowers/specs/2026-10-13-awm-monitor-pane-design.md). The hooks module maps each
// row to one `Text` in a column `Box`; every row is already clipped to the body's columns.
import type { BoardSnapshot, MonitorAgent, MonitorSession, ToolRow } from '../../../types';
import { bar, clip, fmtCost, fmtDuration, fmtSeconds, fmtTokens, padRight, staleIn, statusGlyph } from './format';
import type { AgentMap } from './model';
import { agentCounts, sortedAgents } from './model';

export type Tone = 'normal' | 'accent' | 'dim' | 'error' | 'warning';
export type Row = { text: string; tone: Tone; bold?: boolean };

export type ViewInput = {
  agents: AgentMap;
  session: MonitorSession;
  board: BoardSnapshot | null;
  now: number;
  /** cells across the body (`e.props.bodyColumns`) */
  columns: number;
  /** the most rows to draw; undefined = no cut */
  rows?: number;
};

const TASK = 'Task  ';
const INDENT = ' '.repeat(TASK.length);
const BAR_WIDTH = 10;
const TYPE_MAX = 18;
const SEP = ' · ';

const width = (s: string): number => Array.from(s).length;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** `left` and `right` on one row, `right` flush at `columns`; the left side is cut first. */
export function leftRight(left: string, right: string, columns: number): string {
  if (!right) return clip(left, columns);
  const gap = columns - width(left) - width(right);
  if (gap >= 1) return left + ' '.repeat(gap) + right;
  const room = columns - width(right) - 1;
  if (room >= 8) return `${clip(left, room)} ${right}`;
  return clip(`${left} ${right}`, columns);
}

// ------------------------------------------------------------------- task

export function taskRows(board: BoardSnapshot | null, now: number, columns: number): Row[] {
  const rows: Row[] = [];
  const task = board?.task;
  if (!task) {
    rows.push({ text: clip(`${TASK}no AWM task claimed`, columns), tone: 'dim' });
  } else {
    const head = `${TASK}${task.taskKey ? `${task.taskKey} ` : ''}${task.title}`;
    rows.push({ text: leftRight(head, `${task.status} ${task.priority}`.trim(), columns), tone: 'normal', bold: true });

    const counts = task.subtaskCounts ?? {};
    // the board sends {total, todo, in_progress, done, blocked}: total is not a status
    const { total: sent, ...byStatus } = counts;
    const total =
      typeof sent === 'number' && Number.isFinite(sent)
        ? sent
        : Object.values(byStatus).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
    const done = counts.done ?? 0;
    const parts: string[] = [total > 0 ? `${bar(done, total, BAR_WIDTH)} ${done}/${total} subtasks` : 'no subtasks'];
    if (task.openQuestions > 0) parts.push(`?${plural(task.openQuestions, 'question')}`);
    const stale = staleIn(task.assignedAgent?.staleAt, now);
    if (stale) parts.push(stale);
    if (board?.inboxUnread) parts.push(`inbox ${board.inboxUnread}`);
    if (board?.control) parts.push(board.control);
    rows.push({ text: clip(INDENT + parts.join(SEP), columns), tone: board?.control ? 'warning' : 'normal' });
  }
  if (board && !board.ok) {
    rows.push({ text: clip(`${INDENT}board offline (${board.error ?? 'unknown error'})`, columns), tone: 'error' });
  }
  return rows;
}

// ---------------------------------------------------------------- session

function toolItem(t: ToolRow): string {
  if (t.doneAt === undefined) return `${t.tool} … running`;
  const ms = t.doneAt - t.startedAt;
  return `${t.tool} ${t.isError ? '✗' : '✓'}${ms >= 1000 ? ` ${fmtSeconds(ms)}` : ''}`;
}

/** The newest tool calls that fit, oldest left; `…` leads when older ones were left out. */
export function toolsLine(tools: ToolRow[], columns: number): string {
  const prefix = '  tools  ';
  const room = columns - width(prefix);
  const items: string[] = [];
  let used = 0;
  for (let i = tools.length - 1; i >= 0; i--) {
    const item = toolItem(tools[i] as ToolRow);
    const add = width(item) + (items.length ? width(SEP) : 0);
    // leave room for the leading "… " when older calls are dropped
    const lead = i > 0 ? 2 : 0;
    if (used + add + lead > room && items.length) {
      return clip(`${prefix}… ${items.join(SEP)}`, columns);
    }
    items.unshift(item);
    used += add;
  }
  return clip(prefix + items.join(SEP), columns);
}

export function sessionRows(s: MonitorSession, now: number, columns: number): Row[] {
  const parts: string[] = [];
  if (s.model) parts.push(s.model);
  if (s.turnId !== undefined) {
    const ran = s.turnStartedAt !== undefined ? ` ${fmtDuration(now - s.turnStartedAt)}` : '';
    parts.push(`turn ${s.turnsDone + 1} running${ran}`);
  } else {
    parts.push(s.turnsDone > 0 ? `turn ${s.turnsDone} idle` : 'idle');
  }
  const pct =
    s.contextPercent ??
    (s.contextTokens !== undefined && s.contextWindow ? (s.contextTokens / s.contextWindow) * 100 : undefined);
  if (pct !== undefined && Number.isFinite(pct)) parts.push(`ctx ${Math.round(pct)}%`);
  const t = s.totals;
  const tokIn = t.input + t.cacheRead + t.cacheWrite;
  if (tokIn > 0 || t.output > 0) parts.push(`${fmtTokens(tokIn)} in / ${fmtTokens(t.output)} out`);
  if (s.costUsd !== undefined) parts.push(fmtCost(s.costUsd));
  const rows: Row[] = [
    {
      text: clip(`Session  ${parts.join(SEP)}`, columns),
      tone: s.turnId !== undefined ? 'accent' : 'normal',
      bold: true,
    },
  ];
  if (s.tools.length) rows.push({ text: toolsLine(s.tools, columns), tone: 'normal' });
  return rows;
}

// -------------------------------------------------------------- subagents

const NOTE: Partial<Record<MonitorAgent['status'], string>> = {
  idle: ' (idle)',
  waiting: ' (waiting)',
  failed: ' (failed)',
  killed: ' (killed)',
};

const agentMs = (a: MonitorAgent, now: number): number => (a.endedAt ?? now) - a.startedAt;

export function subagentRows(agents: AgentMap, now: number, columns: number): Row[] {
  const c = agentCounts(agents);
  const list = sortedAgents(agents);
  if (list.length === 0) return [{ text: clip('Subagents  none', columns), tone: 'dim', bold: true }];

  const counts = [`${c.running} running`, `${c.idle} idle`, `${c.done} done`];
  if (c.failed > 0) counts.push(`${c.failed} failed`);
  const rows: Row[] = [{ text: clip(`Subagents  ${counts.join(SEP)}`, columns), tone: 'normal', bold: true }];

  const typeW = Math.min(TYPE_MAX, Math.max(...list.map((a) => width(a.type))));
  const durs = list.map((a) => fmtDuration(agentMs(a, now)));
  const durW = Math.max(...durs.map(width));
  const descs = list.map((a) => a.description + (NOTE[a.status] ?? ''));
  const prefixW = 4 + typeW + 2; // "  ▶ " + type + gap
  const avail = columns - prefixW - 2 - durW;
  const subs = list.map((a) => (a.subtaskTitle ? `  sub: ${a.subtaskTitle}` : ''));
  const subMax = Math.max(...subs.map(width));
  const subReserve = subMax > 0 ? Math.min(subMax, Math.floor(avail * 0.4)) : 0;
  const descW = Math.max(6, Math.min(Math.max(...descs.map(width)), avail - subReserve));

  list.forEach((a, i) => {
    const { glyph, tone } = statusGlyph(a.status);
    const line = `  ${glyph} ${padRight(a.type, typeW)}  ${padRight(descs[i] ?? '', descW)}  ${(durs[i] ?? '').padStart(durW)}${subs[i] ?? ''}`;
    rows.push({ text: clip(line, columns), tone });
  });
  return rows;
}

// ------------------------------------------------------------------- view

/**
 * Task, Session and Subagents rows, each clipped to `columns`. Over `rows`, agent
 * rows are cut from the end first and the last kept row says how many are hidden.
 */
export function buildView(input: ViewInput): Row[] {
  const columns = Math.max(1, Math.floor(input.columns) || 1);
  const head = [...taskRows(input.board, input.now, columns), ...sessionRows(input.session, input.now, columns)];
  const agents = subagentRows(input.agents, input.now, columns);
  const all = [...head, ...agents];
  const max = input.rows;
  if (max === undefined || !Number.isFinite(max) || all.length <= max) return all;
  const limit = Math.max(0, Math.floor(max));
  // header + agent rows fit only partly: keep the counts row, cut agents, say how many
  const agentRoom = limit - head.length - 1; // less the Subagents counts row
  if (agentRoom >= 1) {
    const shown = agents.slice(1, 1 + agentRoom - 1);
    const hidden = agents.length - 1 - shown.length;
    return [...head, agents[0] as Row, ...shown, { text: clip(`  … ${hidden} more`, columns), tone: 'dim' }];
  }
  return all.slice(0, limit);
}
