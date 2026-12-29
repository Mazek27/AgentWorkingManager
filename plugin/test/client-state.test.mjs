// The `node` side of every comparison was recorded from the Node originals into test/golden (helpers/golden.mjs) and is
// not re-recorded to make the client pass.
// The Rust client (crates/awm-client: state.rs, secrets.rs, subagent.rs) against the Node library: same answers and the
// same files, byte for byte. See helpers/client-probe.mjs for the build; skipped without AWM_CLIENT_PROBE.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROBE, viaRust } from './helpers/client-probe.mjs';
import { both, tree } from './helpers/client-state.mjs';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();

/** Same results and files on both sides; returns the values. `errors: true` when calls are expected to fail. */
async function same(calls, { errors = false, ...opts } = {}) {
  const { node, rust } = await both(typeof calls === 'function' ? calls : () => calls, opts);
  expect(rust).toEqual(node);
  if (!errors) expect(node.results.filter((r) => 'error' in r)).toEqual([]);
  return { values: node.results.map((r) => r.value), files: node.files };
}

/** A `setup` writing `{<path under AWM_HOME>: text | object | [text | object, mtime ms]}`; a path ending in `/` is a directory. */
const write = (files) => (home) => {
  for (const [path, spec] of Object.entries(files)) {
    const file = join(home, 'awm', path);
    const [content, mtime] = Array.isArray(spec) ? spec : [spec];
    if (path.endsWith('/')) mkdirSync(file, { recursive: true });
    else {
      mkdirSync(dirname(file), { recursive: true });
      const text = typeof content === 'string' ? content.replaceAll('<home>', home) : JSON.stringify(content);
      writeFileSync(file, text);
    }
    if (mtime) utimesSync(file, mtime / 1000, mtime / 1000);
  }
  // Directory times last: writing a file changes them.
  for (const [path, spec] of Object.entries(files))
    if (path.endsWith('/') && Array.isArray(spec)) utimesSync(join(home, 'awm', path), spec[1] / 1000, spec[1] / 1000);
};

const BROKEN = ['', '{', 'null', '"text"', '5', 'true', '[]', '[1,{"a":2}]', '{}', '\ufeff{"agentId":"a"}', '{"a":1}x'];
const IDS = ['s1', '', '../x', 'ä b/😀', 'a.b-c_D', '..'];

describe.skipIf(!PROBE)('session state', () => {
  it('paths and names', async () => {
    const paths = ['statePath', 'subagentDir', 'pendingDir', 'credsDir', 'beatsDir', 'timerDir'];
    const names = ['', ' ', ' abcdefghij ', 'abc', 'ab', '😀😀😀😀', '\ufeffx'];
    await same([
      ...paths.flatMap((name) => IDS.map((id) => [name, [id]])),
      ...IDS.map((id) => ['pendingPath', ['s1', id]]),
      ...names.map((id) => ['agentName', [id]]),
    ]);
  });

  it('creates, merges, deletes with null and keeps the key order and unknown keys', async () => {
    const { files } = await same([
      ['saveState', ['s1', { agentId: 'a1', taskId: 't1', taskTitle: 'zażółć 😀 "q" \\ \n\t\u0001\u007f\u2028' }]],
      ['saveState', ['s1', { zeta: { b: 1, a: [], o: {}, n: null }, alpha: [1, { x: null }], flag: false, zero: 0 }]],
      ['saveState', ['s1', { agentId: null, missing: null, taskId: 't2' }]],
      ['saveState', ['s1', { agentId: 'again' }]],
      ['saveState', ['s1', { updatedAt: null, 10: 'ten', 9: 'nine', '01': 'x' }]],
      ['saveState', ['s1', {}]],
      ['loadState', ['s1']],
      ['saveState', ['', { a: 1 }]],
      ['loadState', ['']],
      ['saveState', ['ä/😀', { a: 1 }]],
    ]);
    expect(Object.keys(files)).toEqual(['awm', 'awm/sessions', 'awm/sessions/____.json', 'awm/sessions/s1.json']);
    expect(files['awm/sessions']).toMatch(/^700 /);
    expect(files['awm/sessions/s1.json']).toMatch(/^600 \{\n {2}"9": "nine",\n {2}"10": "ten",\n/);
  });

  it('keeps the place of updatedAt, numbers and the mode of an existing file', async () => {
    const raw =
      '{"b":1.0,"updatedAt":"2020-01-01T00:00:00.000Z","a":-0,"f":1798570431001.1235,"e":1e3,"d":0.1,"last":[1.50]}';
    const { files } = await same(
      [
        ['loadState', ['s1']],
        ['saveState', ['s1', { taskId: 't' }]],
        ['saveState', ['s1', { b: null }]],
      ],
      { setup: write({ 'sessions/s1.json': raw }) },
    );
    expect(files['awm/sessions/s1.json']).toContain(
      '{\n  "updatedAt": "<now>",\n  "a": 0,\n  "f": 1798570431001.1235,',
    );
  });

  it.each(BROKEN)('reads and overwrites a state file holding %j', async (text) => {
    await same(
      [
        ['loadState', ['s1']],
        ['saveState', ['s1', { a: null, taskId: 't' }]],
        ['loadState', ['s1']],
      ],
      { setup: write({ 'sessions/s1.json': text }) },
    );
  });

  it('a state file cut in the middle of an emoji by Node stays readable; Rust writes U+FFFD for the half', async () => {
    const title = '😀'.slice(0, 1);
    const calls = [
      ['loadState', ['s1']],
      ['saveState', ['s1', { taskId: 't' }]],
    ];
    const setup = write({ 'sessions/s1.json': { agentId: 'a1', taskTitle: `cut ${title}`, agentSecret: 'x' } });
    const { node, rust } = await both(() => calls, { setup });
    expect(rust.results[1].value).toEqual({
      agentId: 'a1',
      taskTitle: 'cut \ufffd',
      agentSecret: 'x',
      taskId: 't',
      updatedAt: '<now>',
    });
    const file = 'awm/sessions/s1.json';
    expect(node.files[file]).toContain('\\ud83d');
    expect(rust.files[file]).toBe(node.files[file].replace('\\ud83d', '\ufffd'));
  });

  it.skipIf(process.getuid?.() === 0)(
    'a directory it cannot write to is an error, and leaves the state alone',
    async () => {
      const { values } = await same(
        [
          ['saveState', ['s1', { a: 2 }]],
          ['saveSubagent', ['s1', 'x', { a: 2 }]],
          ['saveSubagentCredential', ['s1', 'x', { agentId: 'a', agentSecret: 'topsecret' }]],
          ['saveSubagentStep', ['s1', 'x', { taskId: 't', subtaskId: 's' }]],
          ['startTimer', ['s1', 'x', { startedAt: iso(NOW) }]],
          ['loadState', ['s1']],
        ],
        {
          errors: true,
          setup: (home) => {
            write({ 'sessions/s1.json': { a: 1 } })(home);
            chmodSync(join(home, 'awm', 'sessions'), 0o500);
          },
        },
      );
      expect(values).toEqual([undefined, undefined, undefined, undefined, undefined, { a: 1 }]);
    },
  );

  it('parallel writers leave one whole file and no temporary ones', async () => {
    const home = mkdtempSync(join(tmpdir(), 'awm-client-race-'));
    const env = { AWM_HOME: home, HOME: home, AWM_URL: 'http://127.0.0.1:9' };
    try {
      const calls = (who) =>
        Array.from({ length: 40 }, (_, i) => ['saveState', ['s1', { [who]: i, pad: who.repeat(1000) }]]);
      const start = (who) => [['startTimer', ['s1', 'st', { startedAt: iso(NOW + who) }]]];
      const done = await Promise.all(
        [0, 1, 2, 3].flatMap((i) => [
          viaRust('sequence', [[...start(i), ...calls(`n${i}`)]], { env }),
          viaRust('sequence', [[...start(10 + i), ...calls(`r${i}`)]], { env }),
        ]),
      );
      for (const { value } of done) expect(value.filter((r) => r.error)).toEqual([]);
      const files = tree(home, 0);
      expect(Object.keys(files)).toEqual([
        'sessions',
        'sessions/s1.json',
        'sessions/s1.timers',
        'sessions/s1.timers/st.json',
      ]);
      const state = JSON.parse(readFileSync(join(home, 'sessions', 's1.json'), 'utf8'));
      expect(state.pad).toMatch(/^([nr]\d)\1{999}$/);
      expect(JSON.parse(readFileSync(join(home, 'sessions/s1.timers/st.json'), 'utf8')).subtaskId).toBe('st');
      // Only one of several hooks takes the timer.
      const took = await Promise.all(Array.from({ length: 6 }, () => viaRust('tookTimer', ['s1', 'st'], { env })));
      expect(took.filter((r) => r.value)).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!PROBE)('subagent files', () => {
  it('saves, loads and removes mappings', async () => {
    const { files } = await same([
      ['saveSubagent', ['s1', 'agent-x', { subtaskId: 'st', taskId: null, agentId: 'a', nested: { b: [], a: 1 } }]],
      ['saveSubagent', ['s1', '../y', {}]],
      ['saveSubagent', ['s1', 'gone', { a: 1 }]],
      ['saveSubagent', ['', 'x', { a: 1 }]],
      ['saveSubagent', ['s1', '', { a: 1 }]],
      ['loadSubagent', ['s1', 'agent-x']],
      ['loadSubagent', ['s1', '../y']],
      ['loadSubagent', ['s1', 'nope']],
      ['loadSubagent', ['', 'agent-x']],
      ['removeSubagent', ['s1', 'gone']],
      ['removeSubagent', ['s1', 'nope']],
      ['subagentSubtaskIds', ['s1']],
      ['subagentSubtaskIds', ['']],
      ['subagentSubtaskIds', ['none']],
    ]);
    expect(Object.keys(files)).toHaveLength(5);
  });

  it('credentials and steps: private directory and files, no-op when a part is missing', async () => {
    const { files } = await same([
      ['saveSubagentCredential', ['s1', 'x', { agentId: 'a', agentName: 'n', agentSecret: 'sec' }]],
      ['saveSubagentCredential', ['s1', 'y', { agentId: 'a', agentName: '', agentSecret: 'sec' }]],
      ['saveSubagentCredential', ['s1', 'z', { agentId: 'a', agentName: 'n', agentSecret: '' }]],
      ['saveSubagentCredential', ['s1', 'z', { agentId: '', agentName: 'n', agentSecret: 'sec' }]],
      ['saveSubagentStep', ['s1', 'x', { taskId: 't', subtaskId: 's' }]],
      ['saveSubagentStep', ['s1', 'z', { taskId: 't', subtaskId: '' }]],
      ['loadSubagentCredential', ['s1', 'x']],
      ['loadSubagentCredential', ['s1', 'y']],
      ['loadSubagentCredential', ['s1', 'z']],
      ['loadSubagentStep', ['s1', 'x']],
      ['loadSubagentStep', ['s1', 'z']],
    ]);
    expect(files['awm/sessions/s1.creds']).toBe('700 <dir>');
    expect(files['awm/sessions/s1.creds/x.json']).toBe('600 {"agentId":"a","agentName":"n","agentSecret":"sec"}');
    expect(Object.keys(files)).toHaveLength(6);
  });

  it('unreadable and wrong files', async () => {
    const odd = [
      ...BROKEN,
      '{"agentId":1,"agentSecret":"s","taskId":"t","subtaskId":2}',
      '{"agentId":"a","agentSecret":"","taskId":"","subtaskId":""}',
      '{"agentId":"a","agentSecret":["s"],"subtaskId":"st9"}',
      '{"agentId":"a","agentSecret":"s","extra":{"k":1}}',
    ];
    const files = Object.fromEntries(
      odd.flatMap((text, i) => [
        [`sessions/s1.subagents/f${i}.json`, text],
        [`sessions/s1.creds/f${i}.json`, text],
        [`sessions/s1.creds/f${i}.step.json`, text],
      ]),
    );
    await same(
      [
        ...odd.flatMap((_, i) =>
          ['loadSubagent', 'loadSubagentCredential', 'loadSubagentStep'].map((name) => [name, ['s1', `f${i}`]]),
        ),
        ['subagentSubtaskIds', ['s1']],
      ],
      { setup: write({ ...files, 'sessions/s1.subagents/dir.json/': '' }) },
    );
  });
});

describe.skipIf(!PROBE)('step lock', () => {
  const lockFile = 'sessions/s1.subagents/x.step.lock';
  it('a lock file held by a Node hook blocks Rust for 2 s, a stale one is taken over; it is released', async () => {
    const run = async (files) => {
      const home = mkdtempSync(join(tmpdir(), 'awm-client-lock-'));
      try {
        mkdirSync(join(home, 'awm'));
        write(files)(home);
        const t0 = Date.now();
        const { value } = await viaRust('holdStepLock', ['s1', 'x'], {
          env: { AWM_HOME: join(home, 'awm'), HOME: home },
        });
        return {
          value,
          ms: Date.now() - t0,
          left: Object.keys(tree(join(home, 'awm'), 0)).filter((f) => f.endsWith('.lock')),
        };
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    };
    expect(await run({})).toMatchObject({ value: { taken: true, file: true }, left: [] });
    expect(await run({ [lockFile]: ['', Date.now() - 31_000] })).toMatchObject({ value: { taken: true }, left: [] });
    const held = await run({ [lockFile]: '' });
    expect(held).toMatchObject({ value: { taken: false }, left: [lockFile] });
    expect(held.ms).toBeGreaterThanOrEqual(2000);
  });
});

describe.skipIf(!PROBE)('subtask timers', () => {
  it('starts once, takes, and writes the same file', async () => {
    const { files, values } = await same([
      ['startTimer', ['s1', 'a', { startedAt: iso(NOW), seenMeasuredAt: null }]],
      ['startTimer', ['s1', 'a', { startedAt: iso(NOW + 1) }]],
      ['startTimer', ['s1', 'b', { startedAt: iso(NOW), seenMeasuredAt: iso(NOW - 5) }]],
      ['startTimer', ['s1', 'c/ü', { startedAt: iso(NOW) }]],
      ['startTimer', ['s1', 'd', { startedAt: iso(NOW) }]],
      ['takeTimer', ['s1', 'd']],
      ['takeTimer', ['s1', 'none']],
      ['loadSubtaskTimers', ['s1', null, NOW]],
    ]);
    expect(values.at(-1).a).toEqual({ startedAt: iso(NOW), seenMeasuredAt: null });
    expect(files['awm/sessions/s1.timers/b.json']).toContain(
      `{"subtaskId":"b","startedAt":"${iso(NOW)}","seenMeasuredAt":"${iso(NOW - 5)}"}`,
    );
  });

  const timers = {
    'sessions/s1.timers/ok.json': { subtaskId: 'ok', startedAt: iso(NOW - HOUR), extra: 1 },
    'sessions/s1.timers/edge.json': { subtaskId: 'edge', startedAt: iso(NOW - 7 * DAY) },
    'sessions/s1.timers/old.json': { subtaskId: 'old', startedAt: iso(NOW - 7 * DAY - 1) },
    'sessions/s1.timers/bad.json': { subtaskId: 'bad', startedAt: 'yesterday' },
    'sessions/s1.timers/none.json': { subtaskId: 'none' },
    'sessions/s1.timers/noid.json': { startedAt: iso(NOW) },
    'sessions/s1.timers/other.txt': { subtaskId: 'txt', startedAt: iso(NOW) },
    'sessions/s1.timers/null.json': 'null',
    'sessions/s1.timers/cut.json': '{"subtaskId":',
    'sessions/s1.timers/list.json': '[]',
  };
  const legacy = {
    l1: { startedAt: iso(NOW - HOUR), more: 1 },
    ok: { startedAt: iso(NOW) },
    l2: { startedAt: iso(NOW - 8 * DAY) },
    l3: null,
    l4: 'x',
  };

  it('loads files and the legacy key, and prunes old ones', async () => {
    const { values } = await same(
      [
        ['loadSubtaskTimers', ['s1', { subtaskTimers: legacy }, NOW]],
        ['loadSubtaskTimers', ['s1', { subtaskTimers: [{ startedAt: iso(NOW) }] }, NOW]],
        ['loadSubtaskTimers', ['s1', { subtaskTimers: 'x' }, NOW]],
        ['loadSubtaskTimers', ['', { subtaskTimers: legacy }, NOW]],
      ],
      { setup: write(timers) },
    );
    expect(Object.keys(values[0]).sort()).toEqual(['edge', 'l1', 'ok']);
  });

  it.each([[legacy], [[{ startedAt: iso(NOW) }]], ['x'], [null], [{}]])('migrates the legacy key %j', async (value) => {
    await same([['migrateLegacyTimers', ['s1', NOW]]], {
      setup: write({ ...timers, 'sessions/s1.json': { a: 1, subtaskTimers: value, z: 2 } }),
    });
  });
});

describe.skipIf(!PROBE)('pruning', () => {
  it('locks and the statusline cache after an hour', async () => {
    const { files } = await same([['pruneLocks', [NOW]]], {
      setup: write({
        'locks/old.lock': ['', NOW - HOUR - 1000],
        'locks/edge.lock': ['', NOW - HOUR],
        'locks/old.txt': ['', NOW - DAY],
        'locks/dir.lock/': ['', NOW - DAY],
        'statusline/a.json': ['{}', NOW - DAY],
        'statusline/a.json.1.tmp': ['{}', NOW - DAY],
        'statusline/b.json': ['{}', NOW],
        'statusline/c.txt': ['{}', NOW - DAY],
      }),
    });
    expect(Object.keys(files)).toHaveLength(8);
  });

  it('session states after 30 days; nothing to do without a home', async () => {
    const { files } = await same([['pruneSessionState', [NOW]]], {
      setup: write({
        'sessions/old.json': ['{}', NOW - 30 * DAY - 1000],
        'sessions/edge.json': ['{}', NOW - 30 * DAY],
        'sessions/old.txt': ['', NOW - 40 * DAY],
        'sessions/dir.json/': ['', NOW - 40 * DAY],
      }),
    });
    expect(files).not.toHaveProperty('awm/sessions/old.json');
    await same([
      ['pruneSessionState', [NOW]],
      ['pruneSubagentFiles', [NOW]],
      ['pruneLocks', [NOW]],
    ]);
  });

  it('subagent files after 24 h, timers and credentials after 7 days, parked ones from their deadline', async () => {
    const at = (age) => NOW - age - 1000;
    const files = {};
    for (const kind of ['subagents', 'pending', 'beats', 'timers', 'creds', 'other']) {
      for (const [name, age] of [
        ['fresh', HOUR],
        ['day', DAY],
        ['week', 7 * DAY],
      ])
        files[`sessions/s1.${kind}/${name}.json`] = ['{}', at(age)];
      files[`sessions/empty.${kind}/`] = ['', at(DAY)];
      files[`sessions/new.${kind}/`] = ['', at(0)];
      files[`sessions/file.${kind}`] = ['', at(8 * DAY)];
      files[`sessions/parked.${kind}/run.json`] = [{ parkDeadline: iso(NOW - DAY) }, at(9 * DAY)];
      files[`sessions/parked.${kind}/future.json`] = [{ parkDeadline: iso(NOW + DAY) }, at(9 * DAY)];
      files[`sessions/parked.${kind}/over.json`] = [{ parkDeadline: iso(NOW - DAY - 1) }, at(9 * DAY)];
      files[`sessions/parked.${kind}/odd.json`] = [{ parkDeadline: null }, at(9 * DAY)];
      files[`sessions/parked.${kind}/null.json`] = ['null', at(9 * DAY)];
    }
    // Two runs: the second one meets directories the first one emptied.
    const { files: left } = await same(
      [
        ['pruneSubagentFiles', [NOW]],
        ['pruneSubagentFiles', [NOW + 60 * DAY]],
      ],
      { setup: write(files) },
    );
    const { files: once } = await same([['pruneSubagentFiles', [NOW]]], { setup: write(files) });
    expect(once).toHaveProperty(['awm/sessions/parked.subagents/run.json']);
    expect(once).not.toHaveProperty(['awm/sessions/parked.subagents/over.json']);
    expect(once).not.toHaveProperty(['awm/sessions/empty.subagents']);
    expect(once).toHaveProperty(['awm/sessions/empty.creds']);
    expect(Object.keys(left).length).toBeLessThan(Object.keys(once).length);
  });
});

describe.skipIf(!PROBE)('agent secrets', () => {
  const ids = ['', 'abc', 'abc.sec', 'abc.s.e.c', '.sec', 'abc.', '.'];
  it('splits credentials and patches', async () => {
    await same([
      ...ids.flatMap((id) =>
        ['plainAgentId', 'secretOfCredential', 'agentHeaders', 'agentCredentialOf'].map((f) => [f, [id]]),
      ),
      ...[
        null,
        {},
        { agentSecret: 's', credential: 'issued' },
        { agentSecret: 's' },
        { agentSecret: 's', credential: 'kept' },
        { agentSecret: 's', credential: 'withheld' },
        { agentSecret: '' },
        { agentSecret: 5 },
      ].map((r) => ['secretPatch', [r]]),
    ]);
  });

  const setup = write({
    'sessions/s1.json': { agentId: 'main', agentSecret: 'sec-main' },
    'sessions/s1.subagents/a.json': { agentId: 'both', agentSecret: '' },
    'sessions/s1.subagents/b.json': { agentId: 'both', agentSecret: 'first' },
    'sessions/s1.subagents/c.json': { agentId: 'both', agentSecret: 'second' },
    'sessions/s1.creds/a.json': { agentId: 'cred', agentSecret: 'sec-cred' },
    'sessions/s1.creds/b.json': { agentId: 'both', agentSecret: 'third' },
    'sessions/s1.creds/broken.json': '{',
    'sessions/s2.json': { agentId: 'other', agentSecret: 'sec-other' },
    'sessions/s2.txt': { agentId: 'txt', agentSecret: 'no' },
    'sessions/list.json': '[]',
  });
  const agents = ['main', 'both', 'cred', 'other', 'txt', 'worker', 'main.own', 'nobody'];
  const env = { AWM_AGENT_ID: ' worker.x ', AWM_AGENT_SECRET: ' sec-env ' };

  it('looks in the session, the worker env, then every session', async () => {
    const all = agents.map((a) => ['agentHeaders', [a]]);
    const { values } = await same(all, { setup, env });
    expect(values[3]).toEqual({ 'x-awm-agent-id': 'other', 'x-awm-agent-secret': 'sec-other' });
    const inS1 = await same(
      agents.map((a) => ['agentSecretFor', [a, 's1']]),
      { setup, env },
    );
    expect(inS1.values).toEqual(['sec-main', 'first', 'sec-cred', '', '', 'sec-env', 'own', '']);
    await same([['setCurrentSession', ['s1']], ...all, ['setCurrentSession', ['']], ...all], { setup });
    await same(all, { setup, env: { AWM_AGENT_ID: 'main', AWM_AGENT_SECRET: '  ' } });
  });

  it('remembers secrets in the process', async () => {
    const { values } = await same(
      [
        ['rememberSecret', ['main.zzz', 'kept']],
        ['rememberSecret', ['', 'x']],
        ['rememberSecret', ['both', '']],
        ['agentSecretFor', ['main', 's1']],
        ['agentCredentialOf', ['main.own', 's1']],
        ['agentCredentialOf', ['main', 's1']],
        ['agentSecretFor', ['cred', 's1']],
        ['agentSecretFor', ['cred', 's2']],
      ],
      { setup },
    );
    expect(values.slice(3)).toEqual(['kept', 'main.own', 'main.kept', 'sec-cred', 'sec-cred']);
  });

  it('a failed credential write says nothing about the secret, also with AWM_DEBUG', async () => {
    const home = mkdtempSync(join(tmpdir(), 'awm-client-secret-'));
    try {
      writeFileSync(join(home, 'sessions'), 'a file, not a directory');
      const args = JSON.stringify(['s1', 'x', { agentId: 'a', agentSecret: 'topsecret' }]);
      const env = { ...process.env, AWM_HOME: home, HOME: home, AWM_DEBUG: '1' };
      const r = spawnSync(PROBE, ['saveSubagentCredential', args], { env, encoding: 'utf8' });
      expect(r.stderr).toMatch(/^\[awm\] subagent credential not saved: /);
      expect(r.stdout + r.stderr).not.toContain('topsecret');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!PROBE)('agent types and the delegation marker', () => {
  it('types and advice', async () => {
    const types = [
      '',
      'awm:',
      ':',
      'awm:inbox-digest',
      'inbox-digest',
      'AWM:Inbox-Digest',
      'plugin:awm:inbox-digest',
      ' awm : inbox-digest ',
      'other:inbox-digest',
      'general-purpose',
      'awm:test-runner',
      'board-review',
      'Reviewer',
      'implementer',
      'awm:orchestrator',
      'x:awm:researcher',
      'x:researcher',
      'claude-code-guide',
      ' Statusline-Setup ',
      'awm:claude-code-guide',
    ];
    await same([
      ...types.flatMap((t) => ['lightAgentType', 'isDelegateAgentType', 'isToollessAgentType'].map((f) => [f, [t]])),
      ...types.map((t) => ['sameAgentType', [t, 'inbox-digest']]),
      ...[
        [10, 10, 'a1', 't1'],
        [11, 10, 'a1', 't1'],
        [11, 10, 'a1', 't1', 'direct'],
        [500, 0, 'a1', 't1'],
        [500, 10, 'a1', null],
        [2, 10, 'a1', 't1', 'direct'],
      ].map((args) => ['inboxAdvice', args]),
    ]);
  });

  it('builds and parses the marker', async () => {
    const texts = [
      '',
      'no marker',
      'AWM-Delegate: task=t1 subtask=s1 role=implementer\nrest',
      '  > * - awm-delegate:task=`t1`. role=Researcher',
      'intro\r\nAWM-Delegate: TASK=t1; Role="reviewer"',
      'intro\u2028AWM-Delegate: task=t1 task=t2 role=boss',
      'x AWM-Delegate: task=t1',
      'AWM-Delegate: task=bad/id\nAWM-Delegate: task=t2',
      'AWM-Delegate: subtask=s1',
      'AWM-Delegate:',
      'AWM-Delegat',
      'AWM-Delegate: =x task=a=b',
      'AWM-Delegate: task=t1\u00a0subtask=ä\u3000role=planner',
      `AWM-Delegate: task=${'x'.repeat(64)} subtask=${'x'.repeat(65)}`,
      'żółć-Delegate: task=t1',
    ];
    const { values } = await same([
      ...texts.flatMap((t) => [
        ['parseDelegateMarker', [t]],
        ['isDelegateMarkerLine', [t]],
      ]),
      ...['', ' Planner ', 'researcher', 'other', 'boss'].map((r) => ['normalizeRole', [r]]),
    ]);
    expect(values[4]).toEqual({ taskId: 't1', subtaskId: 's1', role: 'implementer' });
    await same(
      [
        [{ taskId: 't1' }],
        [{ taskId: 't1', subtaskId: 's1', role: 'Implementer' }],
        [{ taskId: '' }],
        [{ taskId: 'a b' }],
        [{ taskId: 't1', subtaskId: 'a.b' }],
        [{ taskId: 't1', role: 'boss' }],
      ].map((args) => ['delegateMarker', args]),
      { errors: true },
    );
  });

  it('step titles', async () => {
    const long = 'słowo 😀 '.repeat(30);
    const prompts = [
      '',
      'one\ntwo',
      '\r\n\n  AWM-Delegate: task=t1\r\n  Do\tthe   thing \r\n',
      long,
      `${'x'.repeat(119)}😀y`,
    ];
    const descriptions = ['', '  a   b ', long, 'y'.repeat(120), 'y'.repeat(121)];
    await same(
      prompts.flatMap((prompt) =>
        descriptions.flatMap((description) =>
          ['', 'Explore'].map((type) => ['subtaskTitle', [{ prompt, description }, type]]),
        ),
      ),
    );
  });
});

describe.skipIf(!PROBE)('a subagent and its transcript', () => {
  const user = (content) => ({ type: 'user', message: { role: 'user', content } });
  const lines = (...entries) => entries.map((e) => `${typeof e === 'string' ? e : JSON.stringify(e)}\n`).join('');
  const file = (id, kind = 'jsonl') => `cc/s1/subagents/agent-${id}.${kind}`;
  const input = (home, id, more = {}) => ({
    session_id: 's1',
    agent_id: id,
    transcript_path: join(home, 'awm', 'cc', 's1.jsonl'),
    ...more,
  });

  it('finds the files', async () => {
    const base = { session_id: 's/1', agent_id: 'Agent-x', transcript_path: '/p//q/s1.jsonl' };
    await same(
      [
        base,
        { ...base, session_id: '' },
        { ...base, agent_id: 'a/b' },
        { ...base, agent_id: '' },
        { ...base, agent_id: 'agent-' },
        { ...base, agent_id: 'ägent-1' },
        { ...base, transcript_path: '/p/agent-x.jsonl' },
        { ...base, transcript_path: '/p/agent-x.jsonl/' },
        { ...base, agent_transcript_path: '/q/agent-x.jsonl' },
        { ...base, agent_transcript_path: '/q/agent-y.jsonl' },
        { ...base, transcript_path: 's1.jsonl' },
        { ...base, transcript_path: '/s1.jsonl' },
        { ...base, transcript_path: '' },
        { ...base, transcript_path: 5 },
        null,
      ].map((i) => ['subagentFiles', [i]]),
    );
  });

  it('reads the prompt and the meta', async () => {
    const texts = {
      plain: lines({ type: 'system' }, 'broken {', user('hello\nthere')),
      blocks: lines(
        user([
          { type: 'text', text: 'a' },
          { type: 'image' },
          null,
          { type: 'text', text: 5 },
          { type: 'text', text: 'b' },
        ]),
      ),
      odd: lines(user({ x: 1 })),
      nomsg: lines({ type: 'user' }, { type: 'user', message: '' }, { type: 'user', message: 'text' }),
      cut: JSON.stringify(user('not complete yet')),
      empty: '',
      half: lines(user(`${'😀'.slice(0, 1)} x`)).replace('\ufffd', '\\ud83d'),
      big: lines({ type: 'system', pad: 'x'.repeat(1024 * 1024) }, user('too late')),
      late: lines({ type: 'system', pad: 'x'.repeat(1024 * 1024 - 200) }, user('in time'), 'x'.repeat(500)),
    };
    const metas = { plain: { agentType: 'Explore', parentAgentId: 'p' }, blocks: '[]', odd: '{', empty: 'null' };
    const setup = write({
      ...Object.fromEntries(Object.entries(texts).map(([id, t]) => [file(id), t])),
      ...Object.fromEntries(Object.entries(metas).map(([id, m]) => [file(id, 'meta.json'), m])),
    });
    const ids = [...Object.keys(texts), 'missing'];
    const { node, rust } = await both(
      (home) =>
        ids.flatMap((id) => [
          ['subagentPrompt', [input(home, id)]],
          ['readSubagentMeta', [input(home, id)]],
        ]),
      { setup },
    );
    const lossy = (r) => JSON.parse(JSON.stringify(r).replaceAll('\\ud83d', '\ufffd'));
    expect(rust.results).toEqual(lossy(node.results));
    expect(node.results[0].value).toBe('hello\nthere');
    expect(node.results[ids.indexOf('late') * 2].value).toBe('in time');
  });

  const mappings = {
    match: { taskId: 't1', subtaskId: 's1', delegated: true, title: 'x' },
    matchNoSub: { taskId: 't1', delegated: true },
    swapped: { taskId: 't9', subtaskId: 's9', delegated: true, role: 'other', agentId: 'a', z: 1 },
    auto: { autoSubtask: true, taskId: 't9', subtaskId: 's9', title: 'x', agentId: 'a' },
    autoSame: { autoSubtask: true, taskId: 't9', subtaskId: 's1' },
    autoNone: { autoSubtask: true, taskId: 't9', subtaskId: null },
    plain: { taskId: 't9', subtaskId: 's9' },
    delegate: { taskId: 't9', delegated: true, agentType: 'awm:implementer' },
    typed: { taskId: 't9', delegated: true, agentType: 'Explore' },
    verified: { taskId: 't9', delegated: true, verified: true },
    empty: {},
  };

  it('verifies mappings against the prompt', async () => {
    const prompts = {
      marker: 'AWM-Delegate: task=t1 subtask=s1 role=implementer\nDo it',
      taskOnly: 'AWM-Delegate: task=t1\nDo it',
      none: 'Look around\nplease',
    };
    const setup = write(Object.fromEntries(Object.entries(prompts).map(([id, p]) => [file(id), lines(user(p))])));
    const { values } = await same(
      (home) =>
        [...Object.keys(prompts), 'missing'].flatMap((id) =>
          Object.values(mappings).flatMap((m) => [
            ['verifySubagent', [input(home, id, { agent_type: 'general-purpose' }), m]],
            ['loadSubagent', ['s1', id]],
          ]),
        ),
      { setup },
    );
    expect(values[6]).toMatchObject({ taskId: 't1', subtaskId: 's1', straySubtaskId: 's9', verified: true });
    // The files themselves (key order included), one mapping per home.
    for (const id of Object.keys(prompts))
      for (const m of Object.values(mappings))
        await same((home) => [['verifySubagent', [input(home, id), m]]], { setup });
  }, 120_000);

  it('parents, ancestors and the actor', async () => {
    const meta = (parentAgentId) => ({ agentType: 'x', parentAgentId });
    const setup = write({
      [file('c1', 'meta.json')]: meta('agent-b1'),
      [file('b1', 'meta.json')]: meta('a1'),
      [file('b1')]: lines(user('AWM-Delegate: task=tB subtask=sB')),
      [file('a1', 'meta.json')]: meta(''),
      [file('loop1', 'meta.json')]: meta('loop2'),
      [file('loop2', 'meta.json')]: meta('loop1'),
      [file('self', 'meta.json')]: meta('agent-self'),
      [file('odd', 'meta.json')]: meta('a/b'),
      [file('num', 'meta.json')]: meta(5),
      ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [file(`d${i}`, 'meta.json'), meta(`d${i + 1}`)])),
      ...Object.fromEntries([2, 3, 4, 5, 6].map((i) => [`sessions/s1.subagents/d${i}.json`, { agentId: `D${i}.sec` }])),
      'sessions/s1.subagents/b1.json': { agentId: 'B', taskId: 'tX', delegated: true },
      'sessions/s1.creds/a1.json': { agentId: 'A.sec', agentSecret: 'sec' },
      'sessions/s1.subagents/own.json': { agentId: null, taskId: 'tO', subtaskId: '' },
      'sessions/s1.subagents/loop2.json': { agentId: 'S.x' },
    });
    const ids = ['c1', 'b1', 'a1', 'loop1', 'self', 'odd', 'num', 'd1', 'own', 'unknown', ''];
    const states = [{}, { agentId: 'S', taskId: 'tS' }, { agentId: '', taskId: null }];
    const { values } = await same(
      (home) =>
        ids.flatMap((id) => {
          const i = input(home, id);
          return [
            ...states.flatMap((s) => [
              ['ancestorAgentIds', [i, s]],
              ['sessionActor', [i, s]],
            ]),
            ['parentSubagentId', [i, null, ' Agent-b1 ']],
            ['parentSubagentId', [i, { parentAgentId: 'p' }, 'q']],
            ['parentSubagentId', [i, {}, '']],
            ['parentSubagent', [i, null, 'b1']],
          ];
        }),
      { setup },
    );
    expect(values[2]).toEqual(['B', 'A', 'S']);
    expect(values[3]).toEqual({ agentId: 'B', taskId: 'tB', subtaskId: 'sB', inSubagent: true });
    expect(values[ids.indexOf('d1') * 10]).toEqual(['D2', 'D3', 'D4', 'D5']);
  });
});
