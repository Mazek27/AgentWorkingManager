import { describe, expect, it } from 'vitest';
import { blankQuoted, gateCommand, isGitCommit, parseUsageReset, StreamTracker, USAGE_LIMIT_RE } from './stream.js';

const bash = (id: string, command: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
const tool = (id: string, name: string, input: Record<string, unknown>) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, content: unknown, isError = false) =>
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  });

describe('gateCommand (ported from the plugin lib.mjs)', () => {
  it('classifies push / pr create / pr merge, also in chains and with git options', () => {
    expect(gateCommand('git push -u origin awm/x')).toBe('push');
    expect(gateCommand('cd w && git -C . push')).toBe('push');
    expect(gateCommand('gh pr create --base main --title t')).toBe('pr-create');
    expect(gateCommand('gh -R o/r pr merge 12')).toBe('pr-merge');
    expect(gateCommand('git status')).toBe('');
    expect(gateCommand(undefined)).toBe('');
  });

  it('ignores quoted text and heredoc bodies', () => {
    expect(gateCommand('echo "git push"')).toBe('');
    expect(gateCommand("git commit -m 'then git push'")).toBe('');
    expect(blankQuoted('cat <<EOF\ngit push\nEOF')).toBe('cat <<EOF');
  });

  it('isGitCommit matches commits, not commit-tree', () => {
    expect(isGitCommit('git add -A && git commit -m x')).toBe(true);
    expect(isGitCommit('git commit-tree abc')).toBe(false);
  });
});

describe('StreamTracker', () => {
  it('maps a push to gates then push, and a PR create to pr with its URL', () => {
    const t = new StreamTracker();
    expect(t.feed(bash('1', 'git push -u origin awm/x'))).toEqual([{ type: 'phase', phase: 'gates' }]);
    expect(t.feed(result('1', 'To origin\n * [new branch] awm/x -> awm/x'))).toEqual([
      { type: 'phase', phase: 'push' },
    ]);
    expect(t.feed(bash('2', 'gh pr create --base main --title "T [awm:abc]"'))).toEqual([]);
    expect(t.feed(result('2', [{ type: 'text', text: 'https://github.com/o/r/pull/42\n' }]))).toEqual([
      { type: 'phase', phase: 'pr', prUrl: 'https://github.com/o/r/pull/42' },
    ]);
    expect(t.prUrl).toBe('https://github.com/o/r/pull/42');
  });

  it('reports a denied or refused push as gates rejected', () => {
    const t = new StreamTracker();
    t.feed(bash('1', 'git push'));
    expect(t.feed(result('1', 'AWM push gate: tests failed', true))).toEqual([
      { type: 'gatesRejected', excerpt: 'AWM push gate: tests failed' },
    ]);
    t.feed(bash('2', 'git push'));
    expect(t.feed(result('2', ' ! [rejected] main -> main (fetch first)'))[0]).toMatchObject({ type: 'gatesRejected' });
  });

  it('the gates script is phase gates', () => {
    const t = new StreamTracker();
    expect(t.feed(bash('1', 'node /p/scripts/awm-gate.mjs run'))).toEqual([{ type: 'phase', phase: 'gates' }]);
  });

  it('progress: an update_subtask status call or a git commit; other calls are not', () => {
    const t = new StreamTracker();
    expect(t.feed(tool('1', 'mcp__plugin_awm_awm__update_subtask', { subtaskId: 's', status: 'done' }))).toEqual([
      { type: 'progress', why: 'subtask done' },
    ]);
    expect(t.feed(tool('2', 'mcp__awm__update_subtask', { subtaskId: 's', title: 'x' }))).toEqual([]);
    expect(t.feed(bash('3', 'git commit -m "x"'))).toEqual([{ type: 'progress', why: 'git commit' }]);
    expect(t.feed(tool('4', 'Read', { file_path: '/x' }))).toEqual([]);
    expect(t.toolCalls).toBe(4);
  });

  it('wait_for_answer starts and ends a wait', () => {
    const t = new StreamTracker();
    expect(t.feed(tool('1', 'mcp__plugin_awm_awm__wait_for_answer', { questionId: 'q' }))).toEqual([
      { type: 'wait', waiting: true },
    ]);
    expect(t.feed(result('1', '{"status":"answered"}'))).toEqual([{ type: 'wait', waiting: false }]);
  });

  it('parses the result event; ignores non-JSON lines', () => {
    const t = new StreamTracker();
    expect(t.feed('not json')).toEqual([]);
    expect(t.feed('{broken')).toEqual([]);
    const ev = t.feed(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        total_cost_usd: 1.25,
        num_turns: 7,
        session_id: 's1',
      }),
    );
    expect(ev).toEqual([
      {
        type: 'result',
        result: { isError: false, subtype: 'success', text: 'done', costUsd: 1.25, turns: 7, sessionId: 's1' },
      },
    ]);
    expect(t.result?.costUsd).toBe(1.25);
  });
});

describe('usage limit', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  it('detects the usual texts', () => {
    expect(USAGE_LIMIT_RE.test('Claude AI usage limit reached|1767232800')).toBe(true);
    expect(USAGE_LIMIT_RE.test('API Error: 429 rate limited')).toBe(true);
    expect(USAGE_LIMIT_RE.test('all good')).toBe(false);
  });
  it('parses an epoch or an ISO reset time in the future, else null', () => {
    expect(parseUsageReset('usage limit reached|1767232800', now)?.toISOString()).toBe('2026-01-01T02:00:00.000Z');
    expect(parseUsageReset('limit resets at 2026-01-01T05:00:00Z', now)?.toISOString()).toBe(
      '2026-01-01T05:00:00.000Z',
    );
    expect(parseUsageReset('usage limit reached|1600000000', now)).toBeNull();
    expect(parseUsageReset('usage limit reached', now)).toBeNull();
  });
});
