// Turn digest (lib/transcript-digest.mjs) and the incremental transcript reader (readTurn in lib.mjs).
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { digest, fileList } from '../hooks/scripts/lib/transcript-digest.mjs';
import { readTurn } from '../hooks/scripts/lib.mjs';

/** One assistant transcript line with the given tool_use blocks, shaped like Claude Code writes them. */
const toolLine = (blocks, over = {}) =>
  JSON.stringify({
    parentUuid: 'p',
    isSidechain: false,
    type: 'assistant',
    timestamp: '2026-10-12T10:00:00.000Z',
    message: {
      id: 'msg_1',
      role: 'assistant',
      model: 'claude-x',
      content: blocks.map(([name, input], i) => ({ type: 'tool_use', id: `toolu_${i}`, name, input })),
    },
    ...over,
  });
const userLine = JSON.stringify({
  type: 'user',
  isSidechain: false,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: 'ok' }] },
});

describe('digest', () => {
  it('collects edits, commits, AWM calls and todo writes; skips sidechain, unknown and broken lines', () => {
    const d = digest([
      toolLine([
        ['Read', { file_path: '/r/a.ts' }],
        ['Edit', { file_path: '/r/a.ts' }],
      ]),
      userLine,
      toolLine(
        [
          ['Write', { file_path: '/r/b.ts' }],
          ['Bash', { command: 'git add -A && git commit -m x' }],
        ],
        { timestamp: '2026-10-12T10:01:00.000Z' },
      ),
      toolLine([
        ['MultiEdit', { file_path: '/r/c.ts' }],
        ['NotebookEdit', { notebook_path: '/r/n.ipynb' }],
        ['Edit', { file_path: '/r/a.ts' }],
      ]),
      toolLine([
        ['mcp__plugin_awm_awm__update_subtask', {}],
        ['mcp__awm__add_note', {}],
        ['mcp__plugin_awm_awm__update_subtask', {}],
      ]),
      toolLine([
        ['TodoWrite', { todos: [] }],
        ['TaskUpdate', {}],
      ]),
      toolLine([['Edit', { file_path: '/r/side.ts' }]], { isSidechain: true }),
      JSON.stringify({ type: 'summary', summary: 'tool_use' }),
      JSON.stringify({ type: 'assistant', message: { content: 'tool_use as text' } }),
      '{"type":"assistant","message":{"content":[{"type":"tool_use"', // truncated last line
    ]);
    expect(d).toEqual({
      toolCalls: 12,
      edits: ['/r/a.ts', '/r/b.ts', '/r/c.ts', '/r/n.ipynb'],
      bashCommits: 1,
      awmCalls: ['update_subtask', 'add_note'],
      todoWrites: 2,
      uncommittedEdits: ['/r/c.ts', '/r/n.ipynb', '/r/a.ts'],
      since: '2026-10-12T10:00:00.000Z',
    });
  });

  it('is empty for no lines or a chat-only turn', () => {
    const empty = {
      toolCalls: 0,
      edits: [],
      bashCommits: 0,
      awmCalls: [],
      todoWrites: 0,
      uncommittedEdits: [],
      since: null,
    };
    expect(digest([])).toEqual(empty);
    expect(digest(undefined)).toEqual(empty);
    expect(
      digest([JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } })]),
    ).toEqual(empty);
  });

  it('fileList shortens paths under cwd and caps the list', () => {
    expect(fileList(['/r/a.ts', '/other/b.ts'], '/r/')).toBe('a.ts, /other/b.ts');
    expect(fileList(['1', '2', '3', '4', '5', '6', '7'], '')).toBe('1, 2, 3, 4, 5 (+2 more)');
  });
});

describe('readTurn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awm-turn-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads only what was appended, leaves a partial last line for the next call, restarts after a shrink', () => {
    const file = join(dir, 't.jsonl');
    writeFileSync(file, 'one\ntwo\n');
    const a = readTurn(file, undefined);
    expect(a.lines).toEqual(['one', 'two']);
    appendFileSync(file, 'three\nfou');
    const b = readTurn(file, a.offset);
    expect(b.lines).toEqual(['three']);
    appendFileSync(file, 'r\n');
    const c = readTurn(file, b.offset);
    expect(c.lines).toEqual(['four']);
    expect(readTurn(file, c.offset)).toEqual({ lines: [], offset: c.offset });
    writeFileSync(file, 'new\n');
    expect(readTurn(file, c.offset).lines).toEqual(['new']);
  });

  it('keeps only the newest maxBytes and drops the cut first line', () => {
    const file = join(dir, 'big.jsonl');
    writeFileSync(file, 'aaaaaaaaaa\nbbbb\ncccc\n');
    const r = readTurn(file, 0, { maxBytes: 12 });
    expect(r.lines).toEqual(['bbbb', 'cccc']);
    expect(r.offset).toBe(21);
  });

  it('null for a missing file or no path', () => {
    expect(readTurn(join(dir, 'missing.jsonl'), 0)).toBeNull();
    expect(readTurn('', 0)).toBeNull();
  });
});
