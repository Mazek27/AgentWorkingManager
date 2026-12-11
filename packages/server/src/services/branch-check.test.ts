import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type GitHubClient, GitHubError } from '../github/client.js';
import { createRateLimitPause } from '../github/rate-limit.js';
import { type BranchCheckProject, branchWarningText, createBranchCheckService } from './branch-check.js';

const SHA_A = '8e43a55aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = '987eb08bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function fakeClient(over: Partial<GitHubClient> = {}) {
  const client = {
    getDefaultBranch: vi.fn(async () => 'main'),
    isCommitOnBranch: vi.fn(async () => true),
    ...over,
  } as unknown as GitHubClient;
  return client;
}

const service = (project: BranchCheckProject | null, client: GitHubClient, timeoutMs?: number) =>
  createBranchCheckService({ projects: { get: () => project } }, client, createRateLimitPause(), { timeoutMs });

const ghProject: BranchCheckProject = { githubRepo: 'o/r', repoUrl: null, rootPath: null };

describe('branchWarningText', () => {
  it('lists short SHAs, at most 5, then +N more', () => {
    expect(branchWarningText([], 'main')).toBeUndefined();
    expect(branchWarningText([SHA_A, SHA_B], 'main')).toBe(
      '2 linked commit(s) not on the default branch main: 8e43a55, 987eb08 (unpushed or unmerged). Push and merge them, or explain in add_note.',
    );
    const many = Array.from({ length: 7 }, (_, i) => `${i}abcdef0123`);
    expect(branchWarningText(many, 'main')).toContain('0abcdef, 1abcdef, 2abcdef, 3abcdef, 4abcdef, +2 more (unpushed');
  });
});

describe('branch check via GitHub', () => {
  it('no warning when every commit is on the default branch', async () => {
    const svc = service(ghProject, fakeClient());
    expect(await svc.check('p', [SHA_A, SHA_B])).toBeUndefined();
  });

  it('warns about commits that are ahead / unknown (client says not on branch)', async () => {
    const client = fakeClient({ isCommitOnBranch: vi.fn(async (_r, _b, sha) => sha !== SHA_B) });
    const svc = service(ghProject, client);
    expect(await svc.check('p', [SHA_A, SHA_B])).toBe(
      '1 linked commit(s) not on the default branch main: 987eb08 (unpushed or unmerged). Push and merge them, or explain in add_note.',
    );
  });

  it('caches the default branch and checks only the most recent 20 commits', async () => {
    const client = fakeClient();
    const svc = service(ghProject, client);
    const shas = Array.from({ length: 30 }, (_, i) => (i + 0x1000).toString(16).padStart(40, '0'));
    await svc.check('p', shas);
    await svc.check('p', shas);
    expect(client.getDefaultBranch).toHaveBeenCalledTimes(1);
    expect(client.isCommitOnBranch).toHaveBeenCalledTimes(40);
    expect(client.isCommitOnBranch).toHaveBeenCalledWith('o/r', 'main', shas[29]);
    expect(client.isCommitOnBranch).not.toHaveBeenCalledWith('o/r', 'main', shas[9]);
  });

  it('GitHub errors give no warning', async () => {
    const svc = service(
      ghProject,
      fakeClient({
        isCommitOnBranch: vi.fn(async () => {
          throw new GitHubError('down', 'unreachable');
        }),
      }),
    );
    expect(await svc.check('p', [SHA_A])).toBeUndefined();
  });

  it('a hanging GitHub call is cut off by the time budget', async () => {
    const svc = service(ghProject, fakeClient({ getDefaultBranch: vi.fn(() => new Promise<string>(() => {})) }), 50);
    expect(await svc.check('p', [SHA_A])).toBeUndefined();
  });

  it('no commits, unknown project, or no repo and no root: no warning', async () => {
    const client = fakeClient();
    expect(await service(ghProject, client).check('p', [])).toBeUndefined();
    expect(await service(null, client).check('p', [SHA_A])).toBeUndefined();
    expect(
      await service({ githubRepo: null, repoUrl: null, rootPath: null }, client).check('p', [SHA_A]),
    ).toBeUndefined();
    expect(client.isCommitOnBranch).not.toHaveBeenCalled();
  });
});

describe('branch check via local git', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const sh = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();

  function repoWithOrigin() {
    const base = mkdtempSync(join(tmpdir(), 'awm-branch-'));
    dirs.push(base);
    const origin = join(base, 'origin.git');
    const work = join(base, 'work');
    sh(base, 'init', '-q', '--bare', '-b', 'main', origin);
    sh(base, 'clone', '-q', origin, work);
    sh(work, 'checkout', '-q', '-B', 'main');
    writeFileSync(join(work, 'a.txt'), 'a');
    sh(work, 'add', '.');
    sh(work, 'commit', '-q', '-m', 'pushed');
    sh(work, 'push', '-q', '-u', 'origin', 'main');
    const pushed = sh(work, 'rev-parse', 'HEAD');
    writeFileSync(join(work, 'b.txt'), 'b');
    sh(work, 'add', '.');
    sh(work, 'commit', '-q', '-m', 'local only');
    const local = sh(work, 'rev-parse', 'HEAD');
    return { work, pushed, local };
  }

  it('warns about the unpushed commit, not the pushed one', async () => {
    const { work, pushed, local } = repoWithOrigin();
    const unused = fakeClient();
    const svc = service({ githubRepo: null, repoUrl: null, rootPath: work }, unused);
    expect(await svc.check('p', [pushed])).toBeUndefined();
    expect(await svc.check('p', [pushed, local])).toBe(
      `1 linked commit(s) not on the default branch main: ${local.slice(0, 7)} (unpushed or unmerged). Push and merge them, or explain in add_note.`,
    );
    expect(unused.getDefaultBranch).not.toHaveBeenCalled();
  });

  it('falls back to git when GitHub is not configured', async () => {
    const { work, local } = repoWithOrigin();
    const client = fakeClient({
      getDefaultBranch: vi.fn(async () => {
        throw new GitHubError('no token', 'not_configured', 503);
      }),
    });
    const svc = service({ githubRepo: 'o/r', repoUrl: null, rootPath: work }, client);
    expect(await svc.check('p', [local])).toContain('not on the default branch main');
  });

  it('a hostile .git/config (fsmonitor, hooksPath) runs no code', async () => {
    const { work, local } = repoWithOrigin();
    const marker = join(work, '..', 'pwned');
    const script = join(work, '..', 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    sh(work, 'config', 'core.fsmonitor', script);
    sh(work, 'config', 'core.pager', script);
    const svc = service({ githubRepo: null, repoUrl: null, rootPath: work }, fakeClient());
    expect(await svc.check('p', [local])).toContain('not on the default branch main');
    expect(existsSync(marker)).toBe(false);
  });

  it('a path that is not a git repo gives no warning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-nogit-'));
    dirs.push(dir);
    const svc = service({ githubRepo: null, repoUrl: null, rootPath: dir }, fakeClient());
    expect(await svc.check('p', [SHA_A])).toBeUndefined();
  });
});
