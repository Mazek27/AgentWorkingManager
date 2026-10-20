/**
 * Reads the `claude -p --output-format stream-json --verbose` output of a worker run line by line (task plan.md §3,
 * §7) and turns it into what the runner reports on the board:
 *
 * - phases: a Bash `git push` (or the gates script `awm-gate.mjs`) -> `gates`; that push succeeding -> `push`;
 *   `gh pr create` succeeding -> `pr` with the PR URL from its output; a denied / failed push -> a "gates rejected" note;
 * - progress (resets the step timer): an `update_subtask` call with a `status`, or a Bash `git commit`;
 * - the final `result` event (error flag, subtype, cost, turns, text).
 *
 * The shell-command regexes are ported from `plugin/hooks/scripts/lib.mjs` (`gateCommand`, `blankQuoted`,
 * `GIT_COMMIT_RE`): the worker must classify a command exactly like the plugin's push gate does, or a push the gate
 * sees would be invisible here. Keep both copies in sync when one changes (the plugin stays dependency-free, so it
 * cannot import this file, and the server cannot import plugin code).
 */
import type { WorkerPhase } from '@awm/shared';

// --- ported from plugin/hooks/scripts/lib.mjs (keep in sync) ------------------------------------------------------
const GIT_COMMIT_RE =
  /(?:^|[\s;&|({`])git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+commit(?![\w-])/;
const GIT_OPTS = String.raw`(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*`;
const GH_OPTS = String.raw`(?:\s+(?:(?:-R|--repo)\s+(?:"[^"]*"|'[^']*'|\S+)|--repo=\S+))*`;
const BOUNDARY = String.raw`(?:^|[\s;&|({\`])`;
const GIT_PUSH_RE = new RegExp(`${BOUNDARY}git${GIT_OPTS}\\s+push(?![\\w-])`);
const GH_PR_CREATE_RE = new RegExp(`${BOUNDARY}gh${GH_OPTS}\\s+pr\\s+create(?![\\w-])`);
const GH_PR_MERGE_RE = new RegExp(`${BOUNDARY}gh${GH_OPTS}\\s+pr\\s+merge(?![\\w-])`);
// Heredoc (header kept, body dropped), PowerShell here-strings, double- and single-quoted strings; leftmost wins.
const QUOTED_RE =
  /(<<-?[ \t]*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)|@'[\s\S]*?'@|@"[\s\S]*?"@|"(?:\\.|[^"\\])*"|'[^']*'/g;

/** The command with the contents of quoted strings and heredoc bodies removed, so quoted text never matches. */
export function blankQuoted(command: string): string {
  return command.replace(QUOTED_RE, (_m, header: string | undefined) => (header !== undefined ? header : '""'));
}

/** Which gated step a shell command runs ('' = none); quoted text never matches. Same as the plugin's `gateCommand`. */
export function gateCommand(command: unknown): '' | 'push' | 'pr-create' | 'pr-merge' {
  if (typeof command !== 'string') return '';
  const text = blankQuoted(command);
  if (GH_PR_MERGE_RE.test(text)) return 'pr-merge';
  if (GH_PR_CREATE_RE.test(text)) return 'pr-create';
  if (GIT_PUSH_RE.test(text)) return 'push';
  return '';
}

export function isGitCommit(command: unknown): boolean {
  return typeof command === 'string' && GIT_COMMIT_RE.test(command);
}
// --- end of the ported part ----------------------------------------------------------------------------------------

/** The gates script of the plugin (#ZB8QJEaaLn-4); running it means the session is in its gates. */
const GATE_SCRIPT_RE = /awm-gate\.mjs/;
/** A pull request URL in `gh pr create` output (GitHub and GitHub Enterprise). */
const PR_URL_RE = /https?:\/\/[^\s"'<>]+\/pull\/\d+/;
/** git's own words for a refused push (a hook denial comes back as an error result instead). */
const PUSH_FAILED_RE = /\[rejected\]|\[remote rejected\]|failed to push|^fatal:|^error:/m;
/** An AWM MCP `update_subtask` tool (`mcp__plugin_awm_awm__update_subtask`, `mcp__awm__update_subtask`). */
const UPDATE_SUBTASK_RE = /(?:^|__)update_subtask$/;
/** The AWM MCP `wait_for_answer` tool. */
const WAIT_FOR_ANSWER_RE = /(?:^|__)wait_for_answer$/;

/** The stream-json `result` event (last line of a run). */
export interface StreamResult {
  isError: boolean;
  subtype: string | null;
  text: string;
  costUsd: number | null;
  turns: number | null;
  sessionId: string | null;
}

export type StreamEvent =
  | { type: 'phase'; phase: WorkerPhase; prUrl?: string }
  | { type: 'progress'; why: string }
  | { type: 'gatesRejected'; excerpt: string }
  /** The session blocks in `wait_for_answer` (start) / got its answer or timed out (end): clocks stop meanwhile. */
  | { type: 'wait'; waiting: boolean }
  | { type: 'result'; result: StreamResult };

type Pending = 'push' | 'pr-create' | 'gate' | 'commit' | 'wait';

const MAX_EXCERPT = 500;

function excerpt(text: string): string {
  const t = text.trim();
  return t.length > MAX_EXCERPT ? `${t.slice(0, MAX_EXCERPT)}…` : t;
}

/** Text of a `tool_result` content (a string or `[{type:'text', text}]`). */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) =>
        c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string'
          ? (c as { text: string }).text
          : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Stateful parser of one Claude session's stream (a resumed session gets a fresh one; `prUrl` is carried by the
 * runner). Feed it every stdout line; it returns the events of that line. Lines that are not JSON are ignored.
 */
export class StreamTracker {
  /** tool_use id -> what the call was. */
  private pending = new Map<string, Pending>();
  prUrl: string | null = null;
  result: StreamResult | null = null;
  /** Tool calls seen (for the finish note when no result event came). */
  toolCalls = 0;

  feed(line: string): StreamEvent[] {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return [];
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return [];
    }
    const events: StreamEvent[] = [];
    const content = (msg.message as { content?: unknown } | undefined)?.content;
    if (msg.type === 'assistant' && Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        if (block?.type === 'tool_use') this.onToolUse(block, events);
      }
    } else if (msg.type === 'user' && Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        if (block?.type === 'tool_result') this.onToolResult(block, events);
      }
    } else if (msg.type === 'result') {
      this.result = {
        isError: msg.is_error === true,
        subtype: typeof msg.subtype === 'string' ? msg.subtype : null,
        text: typeof msg.result === 'string' ? msg.result : '',
        costUsd: num(msg.total_cost_usd),
        turns: num(msg.num_turns),
        sessionId: typeof msg.session_id === 'string' ? msg.session_id : null,
      };
      events.push({ type: 'result', result: this.result });
    }
    return events;
  }

  private onToolUse(block: Record<string, unknown>, events: StreamEvent[]): void {
    this.toolCalls += 1;
    const id = typeof block.id === 'string' ? block.id : '';
    const name = typeof block.name === 'string' ? block.name : '';
    const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
    if (UPDATE_SUBTASK_RE.test(name) && typeof input.status === 'string') {
      events.push({ type: 'progress', why: `subtask ${input.status}` });
      return;
    }
    if (WAIT_FOR_ANSWER_RE.test(name)) {
      events.push({ type: 'wait', waiting: true });
      if (id) this.pending.set(id, 'wait');
      return;
    }
    if (name !== 'Bash') return;
    const command = input.command;
    if (isGitCommit(command)) {
      events.push({ type: 'progress', why: 'git commit' });
      if (id) this.pending.set(id, 'commit');
    }
    const gate = gateCommand(command);
    if (gate === 'push') {
      events.push({ type: 'phase', phase: 'gates' });
      if (id) this.pending.set(id, 'push');
    } else if (gate === 'pr-create') {
      if (id) this.pending.set(id, 'pr-create');
    } else if (typeof command === 'string' && GATE_SCRIPT_RE.test(command)) {
      events.push({ type: 'phase', phase: 'gates' });
      if (id) this.pending.set(id, 'gate');
    }
  }

  private onToolResult(block: Record<string, unknown>, events: StreamEvent[]): void {
    const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
    const kind = this.pending.get(id);
    if (!kind) return;
    this.pending.delete(id);
    const text = resultText(block.content);
    const failed = block.is_error === true;
    if (kind === 'wait') {
      events.push({ type: 'wait', waiting: false });
    } else if (kind === 'push') {
      if (failed || PUSH_FAILED_RE.test(text))
        events.push({ type: 'gatesRejected', excerpt: excerpt(text) || 'no output' });
      else events.push({ type: 'phase', phase: 'push' });
    } else if (kind === 'pr-create' && !failed) {
      const url = PR_URL_RE.exec(text)?.[0];
      if (url) {
        this.prUrl = url;
        events.push({ type: 'phase', phase: 'pr', prUrl: url });
      }
    }
  }
}

/** Matches a Claude usage / rate limit in a result text or stderr (task plan.md §7). */
export const USAGE_LIMIT_RE = /usage limit|rate limit|\b429\b/i;

/**
 * When a usage limit resets: Claude Code reports `...usage limit reached|<epoch seconds>`; an ISO time after
 * "reset(s) at" is taken too. Null when none is found (the caller then waits a default time).
 */
export function parseUsageReset(text: string, now: Date): Date | null {
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch) {
    const at = new Date(Number(epoch[1]) * 1000);
    if (at.getTime() > now.getTime()) return at;
  }
  const iso = /resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(text);
  if (iso) {
    const at = new Date(iso[1]!);
    if (!Number.isNaN(at.getTime()) && at.getTime() > now.getTime()) return at;
  }
  return null;
}
