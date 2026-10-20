// Test helper (not a test file: vitest only runs *.test.*): temporary git repositories for the script tests.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** True when `git` is available; git-dependent tests skip otherwise. */
export const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/**
 * `git init` in `<base>/repo ż` (a path with a space and a non-ASCII character; `objectFormat: 'sha256'` for a SHA-256
 * repository). `base` is `parent` when given, else a
 * new temp folder (the caller removes `base`). Returns `{ base, repo, run, commit, write }`:
 * - `run(...gitArgs)` runs git in the repo and returns trimmed stdout;
 * - `write(relPath, content)` writes a file (creating folders);
 * - `commit(isoDate, message)` stages everything, commits with that author/committer date and returns the sha.
 */
export function makeRepo({ parent, objectFormat } = {}) {
  const base = parent ?? mkdtempSync(join(tmpdir(), 'awm gił-'));
  const repo = join(base, 'repo ż');
  mkdirSync(repo);
  const run = (...args) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run('init', '-q', ...(objectFormat ? [`--object-format=${objectFormat}`] : []));
  const write = (rel, content) => {
    const p = join(repo, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  const commit = (date, message) => {
    run('add', '-A');
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '-m',
        message,
      ],
      {
        env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
        stdio: 'ignore',
      },
    );
    return run('rev-parse', 'HEAD');
  };
  return { base, repo, run, commit, write };
}
