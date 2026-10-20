import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliContext } from './client.js';
import {
  gitHookLines,
  HOOK_END,
  HOOK_START,
  hookBlock,
  installGitHook,
  mergeHookBlock,
  parseCommitRefs,
  removeGitHook,
  removeHookBlock,
  restBaseUrl,
} from './git-hook.js';
import { type CommitInfo, taskLinkCommit } from './link-commit.js';

describe('parseCommitRefs', () => {
  it('collects every marker, deduplicated, in order', () => {
    expect(parseCommitRefs('fix [awm:abcd1234] and [AWM-12]\n\nalso [awm:abcd1234] [awm-12] [XY-3]')).toEqual([
      'abcd1234',
      'AWM-12',
      'XY-3',
    ]);
  });
  it('ignores malformed markers', () => {
    expect(parseCommitRefs('[awm:ab] [A-1] [AWM-0] [AWM-12x] (AWM-5) [awm:] [1AWM-2]', 'main')).toEqual([]);
  });
  it('falls back to the first task key of the branch only without a message marker', () => {
    expect(parseCommitRefs('plain', 'feat/awm-45-thing-awm-9')).toEqual(['AWM-45']);
    expect(parseCommitRefs('x [AWM-1]', 'feat/awm-45-thing')).toEqual(['AWM-1']);
    expect(parseCommitRefs('plain', 'main')).toEqual([]);
    expect(parseCommitRefs('plain')).toEqual([]);
  });
});

describe('hook block', () => {
  const block = hookBlock('/opt/awm/dist/cli.js', 'http://h:4000');
  it('runs link-commit quietly, never failing, with an AWM_URL override', () => {
    expect(block).toContain(
      'node "/opt/awm/dist/cli.js" task link-commit --url "${AWM_URL:-${AWM_MCP_URL:-http://h:4000}}" >/dev/null 2>&1 || true',
    );
    expect(block.startsWith(HOOK_START)).toBe(true);
    expect(block.endsWith(HOOK_END)).toBe(true);
  });
  it('creates a file with a shebang', () => {
    expect(mergeHookBlock(null, block)).toBe(`#!/bin/sh\n\n${block}\n`);
  });
  it('is idempotent and preserves existing content', () => {
    const own = '#!/bin/sh\necho mine\n';
    const once = mergeHookBlock(own, block);
    expect(once.startsWith(own)).toBe(true);
    expect(mergeHookBlock(once, block)).toBe(once);
    const moved = mergeHookBlock(once, hookBlock('/other/cli.js', 'http://x'));
    expect(moved).toContain('/other/cli.js');
    expect(moved).not.toContain('/opt/awm');
    expect(moved.match(/>>> awm post-commit/g)).toHaveLength(1);
    expect(moved.startsWith(own)).toBe(true);
  });
  it('removes only the block', () => {
    const own = '#!/bin/sh\necho mine\n';
    const r = removeHookBlock(`${own}\n${block}\necho after\n`);
    expect(r).toEqual({ found: true, text: '#!/bin/sh\necho mine\necho after\n' });
    expect(removeHookBlock(mergeHookBlock(own, block)).text).toBe(own);
  });
  it('reports a file with nothing else as deletable; no block as not found', () => {
    expect(removeHookBlock(mergeHookBlock(null, block))).toEqual({ found: true, text: null });
    expect(removeHookBlock('#!/bin/sh\necho x\n').found).toBe(false);
  });
  it('strips /mcp from the url', () => {
    expect(restBaseUrl('http://h:4000/mcp/')).toBe('http://h:4000');
  });
});

describe('install / remove in a git repo', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'awm-githook-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('installs executable, re-install unchanged, remove deletes the file', async () => {
    const a = await installGitHook({ targetDir: dir, url: 'http://h:4000/mcp', cliPath: '/x/cli.js' });
    expect(a.action).toBe('created');
    expect(a.path).toBe(path.join(dir, '.git', 'hooks', 'post-commit'));
    expect(statSync(a.path).mode & 0o111).not.toBe(0);
    expect(readFileSync(a.path, 'utf8')).toContain('http://h:4000}');
    expect((await installGitHook({ targetDir: dir, url: 'http://h:4000/mcp', cliPath: '/x/cli.js' })).action).toBe(
      'unchanged',
    );
    expect((await installGitHook({ targetDir: dir, url: 'http://other:1', cliPath: '/x/cli.js' })).action).toBe(
      'updated',
    );
    expect(gitHookLines(a)[0]).toContain(a.path);
    expect((await removeGitHook({ targetDir: dir })).action).toBe('deleted');
    expect(existsSync(a.path)).toBe(false);
    expect((await removeGitHook({ targetDir: dir })).action).toBe('absent');
  });

  it('keeps a user hook when removing', async () => {
    const file = path.join(dir, '.git', 'hooks', 'post-commit');
    writeFileSync(file, '#!/bin/sh\necho mine\n');
    await installGitHook({ targetDir: dir, url: 'http://h:4000', cliPath: '/x/cli.js' });
    expect((await removeGitHook({ targetDir: dir })).action).toBe('removed');
    expect(readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho mine\n');
  });

  it('rejects a directory that is not a repository', async () => {
    const plain = await mkdtemp(path.join(tmpdir(), 'awm-nogit-'));
    try {
      await expect(installGitHook({ targetDir: plain, url: 'http://h' })).rejects.toThrow(/Not a git repository/);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});

describe('taskLinkCommit', () => {
  const info = (over: Partial<CommitInfo> = {}): CommitInfo => ({
    sha: 'a'.repeat(40),
    subject: 'fix thing',
    author: 'Ann',
    committedAt: '2026-01-02T03:04:05+01:00',
    message: 'fix thing\n\n[awm:abcd1234] [AWM-7]',
    branch: 'main',
    ...over,
  });
  function make(opts: { fetch?: CliContext['fetch']; env?: Record<string, string> } = {}) {
    const calls: Array<{ url: string; body: unknown }> = [];
    let out = '';
    let err = '';
    const ctx: CliContext = {
      fetch:
        opts.fetch ??
        (async (url, init) => {
          calls.push({ url, body: JSON.parse(String(init?.body)) });
          return new Response('{}', { status: 200 });
        }),
      cwd: '/x',
      env: { AWM_HOME: '/nonexistent-awm-home', ...opts.env },
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
      readStdin: async () => '',
    };
    return { ctx, calls, out: () => out, err: () => err };
  }

  it('posts sha + meta for each ref and prints one line per task', async () => {
    const h = make({ env: { AWM_MCP_URL: 'http://board:4000/mcp' } });
    expect(await taskLinkCommit(h.ctx, { readCommit: async () => info() })).toBe(0);
    expect(h.calls.map((c) => c.url)).toEqual([
      'http://board:4000/api/tasks/abcd1234/links',
      'http://board:4000/api/tasks/AWM-7/links',
    ]);
    expect(h.calls[0]!.body).toEqual({
      commits: ['a'.repeat(40)],
      commitMeta: [
        { sha: 'a'.repeat(40), subject: 'fix thing', author: 'Ann', committedAt: '2026-01-02T03:04:05+01:00' },
      ],
    });
    expect(h.out().trim().split('\n')).toEqual(['awm: linked aaaaaaa to abcd1234', 'awm: linked aaaaaaa to AWM-7']);
  });

  it('--url beats AWM_URL beats AWM_MCP_URL', async () => {
    const h = make({ env: { AWM_URL: 'http://u:1', AWM_MCP_URL: 'http://m:2/mcp' } });
    await taskLinkCommit(h.ctx, { readCommit: async () => info({ message: '[AWM-1]' }) });
    expect(h.calls[0]!.url).toBe('http://u:1/api/tasks/AWM-1/links');
    const h2 = make({ env: { AWM_URL: 'http://u:1' } });
    await taskLinkCommit(h2.ctx, { url: 'http://flag:3', readCommit: async () => info({ message: '[AWM-1]' }) });
    expect(h2.calls[0]!.url).toBe('http://flag:3/api/tasks/AWM-1/links');
  });

  it('uses the branch key when the message has no marker', async () => {
    const h = make();
    await taskLinkCommit(h.ctx, { readCommit: async () => info({ message: 'plain', branch: 'feat/awm-9-x' }) });
    expect(h.calls[0]!.url).toContain('/api/tasks/AWM-9/links');
  });

  it('prints nothing and posts nothing without a ref', async () => {
    const h = make();
    expect(await taskLinkCommit(h.ctx, { readCommit: async () => info({ message: 'plain' }) })).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.out() + h.err()).toBe('');
  });

  it('exits 0 and warns when the server is down, 404 or git fails', async () => {
    const down = make({ fetch: async () => Promise.reject(new TypeError('fetch failed')) });
    expect(await taskLinkCommit(down.ctx, { readCommit: async () => info() })).toBe(0);
    expect(down.err()).toContain('not reachable');
    const nf = make({ fetch: async () => new Response('{"error":"Task not found"}', { status: 404 }) });
    expect(await taskLinkCommit(nf.ctx, { readCommit: async () => info({ message: '[AWM-7]' }) })).toBe(0);
    expect(nf.err()).toContain('task not found');
    const bad = make();
    expect(await taskLinkCommit(bad.ctx, { readCommit: async () => null })).toBe(0);
    expect(await taskLinkCommit(bad.ctx, { readCommit: async () => Promise.reject(new Error('boom')) })).toBe(0);
  });
});
