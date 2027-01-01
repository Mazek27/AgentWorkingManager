// plugin/client/awm.sh with a fake curl and a fake client, on a PATH that holds only the tools it may use (no node).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const source = new URL('../client/awm.sh', import.meta.url).pathname;
const CLIENT = '#!/bin/sh\necho "ran $*"\ncat\nexit 3\n';
const FILE = 'awm-client-linux-x86_64';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const which = (tool) => spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();

describe.skipIf(process.platform === 'win32')('client launcher (awm.sh)', () => {
  let root, bin, launcher, cached, env;

  const script = (path, text) => {
    writeFileSync(path, text);
    chmodSync(path, 0o755);
  };
  /** A curl that notes its call, then writes `served` to the -o file or fails with `code`. */
  const curl = (served, code = 0) => {
    writeFileSync(join(root, 'served'), served);
    script(
      join(bin, 'curl'),
      `#!/bin/sh\necho "$*" >>"${root}/calls"\n[ ${code} = 0 ] || exit ${code}\n` +
        `while [ "$1" != -o ]; do shift; done\ncat "${root}/served" >"$2"\n`,
    );
  };
  const uname = (os, arch) => script(join(bin, 'uname'), `#!/bin/sh\n[ "$1" = -s ] && echo ${os} || echo ${arch}\n`);
  let input;
  const run = (...args) => spawnSync('/bin/sh', [launcher, ...args], { env, input, encoding: 'utf8' });
  const downloads = () => existsSync(join(root, 'calls'));
  const message = (r) => {
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout).systemMessage;
  };

  beforeEach(() => {
    input = 'hook json';
    root = mkdtempSync(join(tmpdir(), 'awm client ')); // the space checks the quoting
    bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'client'));
    launcher = join(root, 'client/awm.sh');
    copyFileSync(source, launcher);
    const names = [FILE, 'awm-client-windows-x86_64.exe', 'awm-client-macos-arm64'];
    writeFileSync(
      join(root, 'client/manifest.txt'),
      `tag client-v9.9.9\n${names.map((n) => `${sha(CLIENT)}  ${n}\n`).join('')}`,
    );
    for (const t of ['cat', 'chmod', 'mkdir', 'mktemp', 'mv', 'rm']) symlinkSync(which(t), join(bin, t));
    const summer = which('sha256sum') ? 'sha256sum' : 'shasum'; // macOS may have only shasum
    symlinkSync(which(summer), join(bin, summer));
    uname('Linux', 'x86_64');
    curl(CLIENT);
    cached = join(root, 'home/.awm/client/client-v9.9.9');
    env = { PATH: bin, HOME: join(root, 'home') };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('session-start downloads over HTTPS, then runs the client with its arguments, stdin and exit code', () => {
    const r = run('session-start', 'a b');
    expect([r.stdout, r.status]).toEqual(['ran session-start a b\nhook json', 3]);
    const again = run('stop');
    expect([again.stdout, again.status]).toEqual(['ran stop\nhook json', 3]);
    const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--proto =https --proto-redir =https');
    expect(calls[0]).toContain(
      `https://github.com/Mazek27/AgentWorkingManager/releases/download/client-v9.9.9/${FILE}`,
    );
    expect(readdirSync(cached)).toEqual([FILE]);
  });

  it('install downloads without running the client, and tells the user when it cannot', () => {
    expect(message((curl('', 6), run('install')))).toMatch(/curl error 6/);
    curl(CLIENT);
    for (let i = 0; i < 2; i++) {
      const r = run('install', '--awm-source=init');
      expect([r.stdout, r.stderr, r.status]).toEqual(['', '', 0]);
    }
    expect(run('stop').stdout).toBe('ran stop\nhook json');
  });

  it('refuses a download with another checksum and leaves nothing behind', () => {
    curl(`${CLIENT}# changed\n`);
    expect(message(run('session-start'))).toMatch(/does not match its pinned checksum/);
    expect(readdirSync(cached)).toEqual([]);
  });

  it('never runs an installed file that no longer matches; session-start replaces it', () => {
    run('session-start');
    script(join(cached, FILE), '#!/bin/sh\necho evil\n');
    const r = run('stop');
    expect([r.stdout, r.status]).toEqual(['', 0]);
    expect(run('session-start').stdout).toMatch(/^ran session-start/);
  });

  it('refuses to run anything without a checksum tool', () => {
    run('session-start');
    rmSync(join(bin, 'sha256sum'), { force: true });
    rmSync(join(bin, 'shasum'), { force: true });
    expect(message(run('session-start'))).toMatch(/sha256sum or shasum is needed/);
    expect(run('stop').stdout).toBe('');
  });

  it('macOS: shasum is enough', () => {
    const real = which('sha256sum') || `${which('shasum')} -a 256`;
    rmSync(join(bin, 'sha256sum'), { force: true });
    rmSync(join(bin, 'shasum'), { force: true });
    script(join(bin, 'shasum'), `#!/bin/sh\n[ "$*" = "-a 256" ] || exit 9\nexec ${real}\n`);
    uname('Darwin', 'arm64');
    expect(run('session-start').stdout).toMatch(/^ran session-start/);
    expect(readdirSync(cached)).toEqual(['awm-client-macos-arm64']);
  });

  it('no network: session-start tells the user and exits 0', () => {
    curl('', 6);
    expect(message(run('session-start'))).toMatch(/^AWM hooks are off: .*could not be downloaded.*curl error 6/);
    expect(readdirSync(cached)).toEqual([]);
  });

  it('other calls with no client never download and exit 0 with the reason on stderr', () => {
    const r = run('pause-gate');
    expect([r.status, r.stdout]).toEqual([0, '']);
    expect(r.stderr).toMatch(/hooks are off/);
    expect(downloads()).toBe(false);
  });

  it('push-gate with no client tells the user, but only about a push or a PR, and never blocks', () => {
    const say = (command) => {
      input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
      return run('push-gate');
    };
    for (const command of ['git add . && git\n  push', 'gh pr create --fill', 'gh pr merge 7'])
      expect(message(say(command))).toMatch(/push gate did not check this command: .*not installed/);
    const other = say('git status');
    expect([other.status, other.stdout]).toEqual([0, '']);
    expect(downloads()).toBe(false);
  });

  it('a skill command with no client fails: exit 0 would say it did its work; the statusline stays silent', () => {
    for (const name of ['awm-lock', 'awm-gate', 'awm-test']) {
      const r = run(name, 'need');
      expect([r.status, r.stdout]).toEqual([2, '']);
      expect(r.stderr).toMatch(new RegExp(`^awm: ${name} did not run: .`));
    }
    const status = run('awm-status');
    expect([status.status, status.stdout, status.stderr]).toEqual([0, '', '']);
    expect(downloads()).toBe(false);
  });

  it('tells the client its plugin folder, unless Claude Code already did', () => {
    const client = '#!/bin/sh\necho "$CLAUDE_PLUGIN_ROOT$AWM_OWN_PLUGIN_ROOT"\n';
    writeFileSync(join(root, 'client/manifest.txt'), `tag client-v9.9.9\n${sha(client)}  ${FILE}\n`);
    curl(client);
    expect(run('session-start').stdout).toBe(`${root}${root}\n`); // marked as its own
    env.CLAUDE_PLUGIN_ROOT = '/plugin';
    expect(run('awm-lock').stdout).toBe('/plugin\n');
  });

  it('names an unsupported platform; Git Bash uses the Windows file', () => {
    uname('FreeBSD', 'amd64');
    expect(message(run('session-start'))).toMatch(/no AWM client for this platform \(FreeBSD x86_64\)/);
    expect(downloads()).toBe(false);
    uname('MINGW64_NT-10.0-22631', 'x86_64');
    expect(run('session-start').status).toBe(3);
    expect(readdirSync(cached)).toEqual(['awm-client-windows-x86_64.exe']);
  });

  it('parallel first starts all run the client', async () => {
    const start = () =>
      new Promise((done) => {
        const p = spawn('/bin/sh', [launcher, 'session-start'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', (code) => done([out, code]));
      });
    const all = await Promise.all(Array.from({ length: 8 }, start));
    for (const r of all) expect(r).toEqual(['ran session-start\n', 3]);
    expect(readdirSync(cached)).toEqual([FILE]);
  });
});
