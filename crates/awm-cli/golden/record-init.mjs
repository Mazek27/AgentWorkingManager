// Records what the Node CLI (packages/server/src/cli.ts) does for `awm init` in temp directories, for the Rust port
// (crates/awm-cli/src/commands/init/parity_tests.rs): `node crates/awm-cli/golden/record-init.mjs`.
// Each scenario is a start tree plus steps (CLI arguments, environment); after each step the golden keeps the exit code,
// stdout, stderr and the whole resulting tree. The Rust test replays the same steps and must produce the same bytes.
// Machine-specific text is replaced by tokens on both sides: {T} the temp directory, <PLUGIN> the plugin directory,
// <CLI> the command that runs the CLI in a git hook, <BLOCK> the generated CLAUDE.md block (covered by `pnpm check`).
// Never edit init.json by hand, never re-record it to make the Rust side pass.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const cliTs = join(repo, 'packages/server/src/cli.ts');
const plugin = join(repo, 'plugin');
const { CLAUDE_MD_BLOCK } = await import(pathToFileURL(join(repo, 'packages/server/src/cli/claude-md-block.ts')).href);

const OLD_BLOCK = '<!-- awm:start protocol=3 -->\nold text\n<!-- awm:end -->';
const TOKEN = 'abcdefghijklmnopqrstuvwxyz012345';
const PLUGIN_ARG = ['--plugin-dir', '{PLUGIN}'];

/** A step: the CLI arguments (after `awm`) and optional extra environment. */
const init = (...args) => ({ args: ['init', '.', ...args] });
const initIn = (dir, ...args) => ({ args: ['init', dir, ...args] });

const scenarios = [
  { name: 'fresh project', steps: [init(), init()] },
  {
    name: 'fresh project, absolute target and a custom url',
    steps: [initIn('{T}/sub/dir', '--url', 'http://192.168.1.22:4000/mcp')],
  },
  {
    name: 'hooks: stop, then pretool, then all, then none',
    steps: [
      init('--hooks', ...PLUGIN_ARG),
      init('--hooks', ...PLUGIN_ARG),
      init('--hooks', 'pretool', ...PLUGIN_ARG),
      init('--hooks', 'Stop,pretool', ...PLUGIN_ARG),
      init('--hooks', 'all', ...PLUGIN_ARG),
      init(...PLUGIN_ARG),
      init('--hooks', 'none'),
      init('--hooks', 'none'),
    ],
  },
  { name: 'hooks: plugin dir found like Node finds it', steps: [init('--hooks', 'all'), init()] },
  {
    name: 'hooks: non-default url, quoted url, refreshed without --hooks',
    steps: [
      init('--hooks', '--url', 'http://h:4100/mcp/', ...PLUGIN_ARG),
      init('--hooks', '--url', 'http://h:4100/a b"c', ...PLUGIN_ARG),
      init('--url', 'http://other:1/mcp', ...PLUGIN_ARG),
    ],
  },
  {
    name: 'hooks: bad set, bad plugin dir',
    steps: [init('--hooks', 'bogus'), init('--hooks', '--plugin-dir', '{T}/nope'), init('--hooks', ',')],
  },
  {
    name: 'hooks: foreign hooks and settings are kept, removed again by none',
    files: {
      '.claude/settings.local.json': JSON.stringify(
        {
          model: 'opus',
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }],
            PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo a' }] }],
          },
          env: { A: '1' },
        },
        null,
        2,
      ),
      '.gitignore': 'node_modules\n',
    },
    steps: [init('--hooks', 'all', ...PLUGIN_ARG), init('--hooks', 'none'), init('--hooks', 'none')],
  },
  {
    name: 'hooks: disableAllHooks warning, gitignore with settings.local.json',
    files: {
      '.claude/settings.local.json': '{"disableAllHooks": true}\n',
      '.gitignore': '.claude/settings.local.json\n',
    },
    steps: [init('--hooks', ...PLUGIN_ARG)],
  },
  {
    name: 'statusline: on, again, none, custom is kept',
    steps: [
      init('--statusline', ...PLUGIN_ARG),
      init('--statusline', 'on', ...PLUGIN_ARG),
      init('--statusline', '--url', 'http://h:1/mcp', ...PLUGIN_ARG),
      init('--statusline', 'none'),
      init('--statusline', 'none'),
      init('--statusline', 'bogus'),
    ],
  },
  {
    name: 'statusline: a custom statusLine is left alone',
    files: { '.claude/settings.local.json': '{"statusLine": {"type": "command", "command": "my-line"}}\n' },
    steps: [
      init('--statusline', ...PLUGIN_ARG),
      init('--statusline', 'none'),
      init('--hooks', '--statusline', ...PLUGIN_ARG),
    ],
  },
  {
    name: 'statusline together with hooks, then removal of both',
    steps: [init('--hooks', 'all', '--statusline', ...PLUGIN_ARG), init('--remove')],
  },
  {
    name: 'CLAUDE.md: appended to existing text, unchanged on rerun',
    files: { 'CLAUDE.md': '# My project\n\nSome rules.\n\n\n' },
    steps: [init(), init(), init('--remove'), init('--remove')],
  },
  {
    name: 'CLAUDE.md: blank file, CRLF file, no trailing newline',
    files: { 'CLAUDE.md': '   \n' },
    steps: [init()],
  },
  {
    name: 'CLAUDE.md: CRLF text keeps CRLF',
    files: { 'CLAUDE.md': '# CRLF\r\n\r\ntext\r\n' },
    steps: [init(), init('--remove')],
  },
  {
    name: 'CLAUDE.md: outdated block is upgraded in place',
    files: { 'CLAUDE.md': `intro\n\n${OLD_BLOCK}\n\ntail\n` },
    steps: [init('--check'), init(), init('--check')],
  },
  {
    name: 'CLAUDE.md: legacy marker without version',
    files: { 'CLAUDE.md': '<!-- awm:start -->\nold\n<!-- awm:end -->\n' },
    steps: [init('--check'), init()],
  },
  {
    name: 'CLAUDE.md: locally modified block is replaced',
    files: { 'CLAUDE.md': `${CLAUDE_MD_BLOCK.replace('Heartbeat', 'Beat')}\n` },
    steps: [init('--check'), init()],
  },
  {
    name: 'CLAUDE.md: newer block needs --force',
    files: { 'CLAUDE.md': '<!-- awm:start protocol=9999 -->\nfuture\n<!-- awm:end -->\n' },
    steps: [init('--check'), init(), init('--force'), init('--check')],
  },
  {
    name: 'CLAUDE.md: corrupt blocks are refused and nothing else is written',
    files: { 'CLAUDE.md': '<!-- awm:start protocol=52 -->\nno end marker\n' },
    steps: [init('--check'), init(), init('--force'), init('--remove')],
  },
  {
    name: 'CLAUDE.md: two start markers',
    files: { 'CLAUDE.md': `${OLD_BLOCK}\n${OLD_BLOCK}\n` },
    steps: [init('--check'), init()],
  },
  {
    name: '.mcp.json: other servers and headers are kept',
    files: {
      '.mcp.json': JSON.stringify(
        {
          mcpServers: {
            other: { command: 'x' },
            awm: { type: 'http', url: 'http://old', headers: { 'X-A': '1', authorization: 'Bearer old' } },
          },
          extra: [1, 2],
        },
        null,
        2,
      ),
    },
    steps: [init(), init('--token-env'), init('--token-env', 'MY_TOKEN'), init('--no-token'), init('--remove')],
  },
  {
    name: '.mcp.json: token options',
    files: { 'awmhome/token': `${TOKEN}\n` },
    steps: [
      { args: ['init', '.', '--token', TOKEN], env: { AWM_HOME: '{T}/awmhome' } },
      { args: ['init', '.', '--token'], env: { AWM_HOME: '{T}/awmhome' } },
      { args: ['init', '.', '--check'], env: { AWM_HOME: '{T}/awmhome' } },
      { args: ['init', '.', '--token', 'short'] },
      { args: ['init', '.', '--token', 'has space in it but long'] },
      { args: ['init', '.', '--token-env', 'bad name'] },
      { args: ['init', '.', '--token', TOKEN, '--token-env'] },
      { args: ['init', '.', '--no-token', '--token-env'] },
      { args: ['init', '.', '--token-env', 'AWM_TOKEN'] },
      { args: ['init', '.', '--check'], env: { AWM_TOKEN: 'x' } },
      { args: ['init', '.', '--check'] },
    ],
  },
  {
    name: '.mcp.json: token header without a token file',
    steps: [{ args: ['init', '.', '--token'], env: { AWM_HOME: '{T}/nohome' } }],
  },
  {
    name: '.mcp.json: custom and odd Authorization headers are reported by --check',
    files: { '.mcp.json': '{"mcpServers":{"awm":{"type":"http","url":"u","headers":{"Authorization":"Basic abc"}}}}' },
    steps: [init('--check')],
  },
  {
    name: '.mcp.json: literal token reported by --check',
    files: {
      '.mcp.json': `{"mcpServers":{"awm":{"type":"http","url":"u","headers":{"Authorization":"Bearer ${TOKEN}"}}}}`,
    },
    steps: [init('--check'), init()],
  },
  {
    name: '.mcp.json: no awm server, empty file, not an object',
    files: { '.mcp.json': '{"mcpServers": {"x": {}}}' },
    steps: [init('--check'), init('--remove')],
  },
  {
    name: '.mcp.json: awm only server is removed with the file',
    steps: [init(), init('--remove')],
  },
  {
    name: 'repo settings and permissions: switches',
    steps: [init('--no-repo-settings', '--no-permissions'), init('--no-permissions'), init()],
  },
  {
    name: 'repo settings: an existing file is kept, a default one is removed, a custom one stays',
    files: { '.claude/awm.json': '{"autoClaim": true}\n' },
    steps: [init(), init('--check'), init('--remove')],
  },
  {
    name: 'repo settings: a file that is not an object is only reported (parse error texts differ per engine)',
    files: { '.claude/awm.json': '[1]' },
    steps: [init('--check')],
  },
  {
    name: 'permissions: foreign allow entries stay, ours are added once and removed again',
    files: {
      '.claude/settings.json': JSON.stringify(
        { permissions: { allow: ['Bash(ls:*)'], deny: ['Bash(rm:*)'] }, model: 'x' },
        null,
        2,
      ),
    },
    steps: [init(), init(), init('--remove')],
  },
  {
    name: 'permissions: an unusable settings.json is left alone with a warning',
    files: { '.claude/settings.json': '{"permissions": []}' },
    steps: [init(), init('--remove')],
  },
  {
    name: 'permissions: allow of the wrong type',
    files: { '.claude/settings.json': '{"permissions": {"allow": "x"}}' },
    steps: [init()],
  },
  {
    name: 'check: a fresh directory and a fully initialised one',
    steps: [
      init('--check'),
      init('--hooks', 'all', '--statusline', ...PLUGIN_ARG),
      init('--check', ...PLUGIN_ARG),
      init('--check'),
    ],
  },
  {
    name: 'check: outdated hooks and statusline',
    steps: [
      init('--hooks', ...PLUGIN_ARG),
      init('--statusline', ...PLUGIN_ARG),
      init('--check', '--url', 'http://elsewhere:9/mcp', ...PLUGIN_ARG),
      init('--check', '--plugin-dir', '{T}/nope'),
    ],
  },
  {
    name: 'remove: everything written by init goes, foreign content stays',
    files: {
      'CLAUDE.md': '# Mine\n\ntext\n',
      '.mcp.json': '{"mcpServers": {"other": {"command": "x"}}}',
      '.claude/settings.local.json': '{"model": "opus"}',
      '.claude/settings.json': '{"permissions": {"allow": ["x"]}}',
    },
    steps: [init('--hooks', 'all', '--statusline', ...PLUGIN_ARG), init('--remove'), init('--remove')],
  },
  { name: 'remove: nothing to remove', steps: [init('--remove')] },
  {
    name: 'remove: a customised repo settings file stays and so does .claude',
    steps: [init(), { args: ['init', '.', '--remove'] }],
    files: { '.claude/keep.txt': 'x' },
  },
  {
    name: 'invalid JSON in existing files stops init before anything is written',
    files: { '.claude/settings.local.json': '[1]' },
    steps: [init('--hooks', ...PLUGIN_ARG)],
  },
  {
    name: 'git hook: install, rerun, foreign hook, remove',
    git: true,
    steps: [
      { args: ['init', '.', '--git-hook'], env: { AWM_URL: '', AWM_MCP_URL: '' } },
      { args: ['init', '.', '--git-hook'] },
      { args: ['init', '.', '--git-hook', '--url', 'http://h:4000/mcp/'] },
      { args: ['init', '.', '--git-hook', '--remove'] },
      { args: ['init', '.', '--git-hook', '--remove'] },
    ],
  },
  {
    name: 'git hook: url from the environment, quoting',
    git: true,
    steps: [
      { args: ['init', '.', '--git-hook'], env: { AWM_MCP_URL: 'http://env-mcp:1/mcp' } },
      { args: ['init', '.', '--git-hook'], env: { AWM_URL: 'http://env-url:2', AWM_MCP_URL: 'http://env-mcp:1/mcp' } },
      { args: ['init', '.', '--git-hook', '--url', 'http://a"b$c`d\\e:1'] },
    ],
  },
  {
    name: 'git hook: keeps an existing hook and removes only its own block',
    git: true,
    files: { '.git/hooks/post-commit': '#!/bin/sh\necho "my hook"\n' },
    steps: [
      { args: ['init', '.', '--git-hook'] },
      { args: ['init', '.', '--git-hook'] },
      { args: ['init', '.', '--git-hook', '--remove'] },
    ],
  },
  {
    name: 'git hook: not a git repository',
    steps: [{ args: ['init', '.', '--git-hook'] }, { args: ['init', '.', '--git-hook', '--remove'] }],
  },
];

// ---- recording ----

const normalise = (text, T) => {
  let out = text.split(T).join('{T}').split(plugin).join('<PLUGIN>');
  out = out.split(CLAUDE_MD_BLOCK).join('<BLOCK>');
  out = out.split(`node "${join(repo, 'packages/server/src/cli.js')}"`).join('<CLI>');
  return out;
};

const subst = (s, T) => s.replaceAll('{T}', T).replaceAll('{PLUGIN}', plugin);

function snapshot(T) {
  const files = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = relative(T, abs);
      if (rel === '.git' || rel.startsWith('.git/')) {
        if (rel === '.git' || rel === '.git/hooks') walk(abs);
        else if (rel === '.git/hooks/post-commit') {
          files[rel] = { text: normalise(readFileSync(abs, 'utf8'), T), exec: (statSync(abs).mode & 0o111) !== 0 };
        }
        continue;
      }
      if (statSync(abs).isDirectory()) {
        files[`${rel}/`] = null;
        walk(abs);
      } else files[rel] = { text: normalise(readFileSync(abs, 'utf8'), T) };
    }
  };
  walk(T);
  return files;
}

const cleanStderr = (s) =>
  s
    .split('\n')
    .filter((l) => !l.startsWith('(node:') && !l.startsWith('(Use `node --trace-warnings'))
    .join('\n');

const recorded = [];
for (const sc of scenarios) {
  const base = mkdtempSync(join(tmpdir(), 'awm-init-golden-'));
  const T = join(base, 'proj');
  mkdirSync(T);
  if (sc.git) spawnSync('git', ['init', '-q'], { cwd: T });
  for (const [rel, content] of Object.entries(sc.files ?? {})) {
    mkdirSync(dirname(join(T, rel)), { recursive: true });
    writeFileSync(join(T, rel), content);
  }
  const steps = [];
  for (const step of sc.steps) {
    const env = { PATH: process.env.PATH, HOME: join(base, 'home') };
    for (const [k, v] of Object.entries(step.env ?? {})) env[k] = subst(v, T);
    const args = step.args.map((a) => subst(a, T));
    const r = spawnSync(
      process.execPath,
      ['--experimental-transform-types', '--import', join(here, 'register-ts.mjs'), cliTs, ...args],
      { cwd: T, env, encoding: 'utf8' },
    );
    steps.push({
      args: step.args,
      env: step.env ?? {},
      exit: r.status,
      stdout: normalise(r.stdout, T),
      stderr: normalise(cleanStderr(r.stderr), T),
      files: snapshot(T),
    });
  }
  recorded.push({ name: sc.name, git: sc.git ?? false, files: sc.files ?? {}, steps });
  rmSync(base, { recursive: true, force: true });
}

writeFileSync(join(here, 'init.json'), `${JSON.stringify(recorded, null, 1)}\n`);
console.log(`recorded ${recorded.length} scenarios, ${recorded.reduce((n, s) => n + s.steps.length, 0)} steps`);
