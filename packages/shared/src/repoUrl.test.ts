import { describe, expect, it } from 'vitest';
import {
  RegisterAgentInput,
  RegisterWorkerInput,
  canonicalRepoUrl,
  effectiveGithubRepo,
  githubRepoFromUrl,
  sameRepoUrl,
} from './index.js';

describe('canonicalRepoUrl', () => {
  it.each([
    ['git@github.com:Owner/Repo.git', 'https://github.com/Owner/Repo'],
    ['git@github.com:Owner/Repo', 'https://github.com/Owner/Repo'],
    ['github.com:Owner/Repo.git', 'https://github.com/Owner/Repo'],
    ['ssh://git@github.com/Owner/Repo', 'https://github.com/Owner/Repo'],
    ['ssh://git@github.com:22/Owner/Repo.git', 'https://github.com/Owner/Repo'],
    ['git+ssh://git@github.com/Owner/Repo.git', 'https://github.com/Owner/Repo'],
    ['ssh+git://git@github.com/Owner/Repo.git', 'https://github.com/Owner/Repo'],
    ['git://host.example/o/r', 'https://host.example/o/r'],
    ['https://user:token@github.com/Owner/Repo.git/', 'https://github.com/Owner/Repo'],
    ['https://github.com/Owner/Repo/', 'https://github.com/Owner/Repo'],
    ['https://github.com/Owner/Repo.GIT', 'https://github.com/Owner/Repo'],
    ['http://GitHub.com/o/r', 'https://github.com/o/r'],
    ['HTTPS://www.GitHub.com/o/r', 'https://github.com/o/r'],
    ['https://github.com:443/o/r?x=1#frag', 'https://github.com/o/r'],
    ['  git@github.com:Mazek27/AgentWorkingManager.git\n', 'https://github.com/Mazek27/AgentWorkingManager'],
    ['git@gitlab.com:group/sub/repo.git', 'https://gitlab.com/group/sub/repo'],
    ['https://gitlab.example.org/a/b/c.git', 'https://gitlab.example.org/a/b/c'],
    ['ssh://git@git.internal.corp:2222/team/project.git', 'https://git.internal.corp/team/project'],
    ['git@localhost:o/r.git', 'https://localhost/o/r'],
    ['git@host.example:/srv/repo.git', 'https://host.example/srv/repo'],
    ['https://github.com//o//r.git', 'https://github.com/o/r'],
  ])('%s -> %s', (raw, expected) => {
    expect(canonicalRepoUrl(raw)).toBe(expected);
  });

  it.each([
    [null],
    [undefined],
    [''],
    ['   '],
    ['/srv/repo.git'],
    ['file:///srv/repo.git'],
    ['../x'],
    ['./repo'],
    ['repo'],
    ['plain words'],
    ['C:\\repos\\x'],
    ['C:/repos/x'],
    ['alias:owner/repo'],
    ['github.com/o/r'],
    ['https://github.com'],
    ['https://github.com/'],
    ['https://github.com/.git'],
    ['https://github.com/o/../r'],
    ['ftp://host.example/o/r'],
    ['ssh://git@github.com:Owner/Repo.git'],
    ['https://bad_host!/o/r'],
    ['https://github.com/o/r with space'],
  ])('%s -> null', (raw) => {
    expect(canonicalRepoUrl(raw)).toBeNull();
  });

  it('never throws on odd input', () => {
    for (const raw of ['://', '@:', 'a@b:', 'ssh://', 'https://@/', '\u0000', 'x'.repeat(10_000), 42 as unknown as string]) {
      expect(() => canonicalRepoUrl(raw)).not.toThrow();
    }
  });
});

describe('sameRepoUrl', () => {
  it('matches the ssh and https forms of one repository', () => {
    expect(sameRepoUrl('git@github.com:Mazek27/AgentWorkingManager.git', 'https://github.com/Mazek27/AgentWorkingManager')).toBe(true);
  });

  it('ignores owner/repo case', () => {
    expect(sameRepoUrl('https://github.com/mazek27/agentworkingmanager', 'git@github.com:Mazek27/AgentWorkingManager.git')).toBe(true);
  });

  it('distinguishes different repositories and hosts', () => {
    expect(sameRepoUrl('https://github.com/o/a', 'https://github.com/o/b')).toBe(false);
    expect(sameRepoUrl('https://github.com/o/r', 'https://gitlab.com/o/r')).toBe(false);
  });

  it('is false when either side does not canonicalise', () => {
    expect(sameRepoUrl(null, null)).toBe(false);
    expect(sameRepoUrl('/srv/repo.git', '/srv/repo.git')).toBe(false);
    expect(sameRepoUrl('https://github.com/o/r', undefined)).toBe(false);
  });
});

describe('register inputs accept any remote form', () => {
  it.each([RegisterAgentInput, RegisterWorkerInput])('repoUrl is an optional trimmed string', (schema) => {
    const base =
      schema === RegisterAgentInput
        ? { name: 'a', project: 'p' }
        : { project: 'p', host: 'h', slot: 1, version: '1.0.0' };
    expect(schema.parse(base)).not.toHaveProperty('repoUrl');
    expect(schema.parse({ ...base, repoUrl: ' git@github.com:o/r.git ' }).repoUrl).toBe('git@github.com:o/r.git');
    expect(schema.parse({ ...base, repoUrl: 'not a url' }).repoUrl).toBe('not a url');
    expect(schema.safeParse({ ...base, repoUrl: 'x'.repeat(501) }).success).toBe(false);
  });
});

describe('github helpers stay unchanged', () => {
  it('githubRepoFromUrl and effectiveGithubRepo still read https URLs only', () => {
    expect(githubRepoFromUrl('https://github.com/o/r.git')).toBe('o/r');
    expect(githubRepoFromUrl('git@github.com:o/r.git')).toBeNull();
    expect(effectiveGithubRepo({ githubRepo: null, repoUrl: 'https://github.com/o/r' })).toBe('o/r');
  });
});
