// The Rust client's pure logic behind notify, the Stop hook, posttool-links and the tool trace (toast.rs,
// transcript_digest.rs, task_key.rs, tool_trace.rs) answers like its Node original. Skipped without AWM_CLIENT_PROBE.
import { describe, expect, it } from 'vitest';
import { summarize } from '../hooks/scripts/lib/tool-trace.mjs';
import { digest, fileList } from '../hooks/scripts/lib/transcript-digest.mjs';
import { toastCommand, toastText } from '../hooks/scripts/toast.mjs';
import { findTaskKeys } from '../scripts/lib/taskKey.mjs';
import { PROBE, viaRust } from './helpers/client-probe.mjs';

async function same(name, fn, ...args) {
  const node = JSON.parse(JSON.stringify({ value: fn(...args) }));
  expect(await viaRust(name, args), `${name}(${JSON.stringify(args)})`).toEqual(node);
}

describe.skipIf(!PROBE)('toast', () => {
  it('text: control characters, whitespace, clipping, surrogate pairs', async () => {
    for (const [title, body] of [
      ['  AWM:\tinput\r\nneeded \u0007 ', 'a\u0000b\n\n  c\u001b[31m d\u007f\u009f e\u2028f\ufeff'],
      ['t'.repeat(100), 'b'.repeat(500)],
      ['x'.repeat(60), 'y'.repeat(240)],
      [`${'x'.repeat(58)}😀😀`, `${'x'.repeat(237)} 😀 tail`],
      ['', ''],
    ]) {
      await same('toastText', toastText, title, body);
    }
  });

  it('command per platform', async () => {
    for (const platform of ['win32', 'darwin', 'linux', 'aix']) {
      await same('toastCommand', toastCommand, platform, 'AWM: "q" $(rm -rf /) `x`', "it's; & | <tag> zażółć");
    }
  });
});

describe.skipIf(!PROBE)('digest, file list, task keys, trace summary', () => {
  it('digest', async () => {
    const use = (name, input, extra = {}) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { content: [{ type: 'tool_use', name, input }] },
        ...extra,
      });
    const lines = [
      'not json tool_use',
      use('Edit', { file_path: '/r/a.ts' }),
      use('NotebookEdit', { notebook_path: '/r/n.ipynb' }),
      use('Bash', { command: 'git commit -m x' }),
      use('Write', { file_path: '/r/b.ts' }),
      use('Write', { file_path: '/r/b.ts' }),
      use('mcp__plugin_awm_awm__add_note', {}),
      use('mcp__awm__get_task', {}),
      use('TodoWrite', {}),
      use('Read', null, { isSidechain: true }),
      use('Bash', { command: 'echo "git commit"' }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_use', name: 'Edit', input: {} }] } }),
    ];
    await same('digest', digest, lines);
    await same('digest', digest, []);
  });

  it('fileList', async () => {
    const files = ['/r/a.ts', 'C:\\r\\b.ts', '/other/c.ts', 'd', 'e', 'f', 'g'];
    for (const cwd of ['/r', '/r/', 'C:\\r', '']) await same('fileList', fileList, files, cwd);
  });

  it('findTaskKeys', async () => {
    for (const text of [
      'feat/AWM-12-and-awm-12',
      'AWM-012 AWM-0 A-1 ABCDEFGHIJK-1 ab-1234567890 x_AB-3 AB-4x 1AB-5',
      'aa-bb-12-13',
      'fix/utf-8',
      'ąAB-7ą',
      '',
    ]) {
      await same('findTaskKeys', findTaskKeys, text);
    }
  });

  it('summarize', async () => {
    for (const [tool, input] of [
      ['Bash', { command: 'TOKEN=x /usr/bin/git commit -m secret' }],
      ['Bash', { command: '("C:\\tools\\gh.EXE" pr create)' }],
      ['PowerShell', { command: '$x | y' }],
      ['Read', { file_path: 'C:\\a\\b.ts' }],
      ['NotebookEdit', { notebook_path: '/a/n.ipynb' }],
      ['Agent', { subagent_type: 'awm:reviewer' }],
      ['Skill', { skill: 'x'.repeat(200) }],
      ['WebFetch', { url: 'https://user:pw@Example.com:8080/p?token=1' }],
      ['WebFetch', { url: 'nonsense' }],
      ['mcp__plugin_awm_awm__claim_task', {}],
      ['mcp__memory__memory_read', {}],
      ['Glob', { pattern: 'x' }],
    ]) {
      await same('summarize', summarize, tool, input);
    }
  });
});
