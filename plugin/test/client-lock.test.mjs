// The Rust client's lock.rs, need.rs and park.rs answer like lib/lock.mjs, lib/need.mjs and lib/park.mjs, and a lock taken
// by one side is seen, waited for and released by the other. The function tests need AWM_CLIENT_PROBE, the exchange
// tests AWM_CLIENT_BIN; skipped without.
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as lock from '../scripts/lib/lock.mjs';
import { leaseNeed } from '../scripts/lib/need.mjs';
import { DEFAULT_LOCK } from '../scripts/lib/orchestrate.mjs';
import { PROBE, viaNode, viaRust } from './helpers/client-probe.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

const plain = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const HELPER = '../../test/helpers/client-lock.mjs';

describe.skipIf(!PROBE)('lock.mjs', () => {
  // On purpose not as in Node: the holder never writes its owner file through a link planted under a known name.
  const HOLDER = lock.HOLDER_SCRIPT.replace('tmp="$1.tmp.$$"\nprintf', 'tmp="$1.tmp.$3"\n(set -C; printf').replace(
    '> "$tmp" &&',
    '> "$tmp") &&',
  );
  // JavaScript originals with another name or shape in Rust.
  const js = {
    ...lock,
    constants: () => ({
      ...Object.fromEntries(Object.entries(lock).filter(([k, v]) => /^[A-Z_]+$/.test(k) && !(v instanceof RegExp))),
      HOLDER_SCRIPT: HOLDER,
      DEFAULT_LOCK,
    }),
    holderArgs: (o) => lock.holderArgs(o).map((a) => (a === lock.HOLDER_SCRIPT ? HOLDER : a)),
    isTicketName: (s) => lock.TICKET_RE.test(s),
    isLeaseName: (s) => lock.LEASE_NAME_RE.test(s),
    ticketState: (t, now, mtimeMs) => lock.ticketState(t, { now, mtimeMs, alive: (pid) => pid === 1 }),
    describeOwner: (text) => lock.describeOwner(lock.parseOwner(text)),
    Number: (s) => (Number.isFinite(Number(s)) ? Number(s) : null),
  };

  it('every function over a table of arguments', async () => {
    const calls = [['constants', []]];
    const add = (name, ...rows) => calls.push(...rows.map((args) => [name, args]));
    add('lockPaths', ['/tmp/x.lock', 'ab'], ['ł ż', '']);
    const names = ['00000000000005-ab12', '0000000000005-ab', '00000000000005-', '00000000000005-AB', 'x', '.tmp-1'];
    add('isTicketName', ...names.map((n) => [n]), ['000000000000050-ab'], ['00000000000005-ab\n']);
    add('ticketName', [5, 'ab'], [-3, 'ab'], [1792015016138, '00ff'], [123456789012345, 'a']);
    const text = 'pid=42\nowner=a=b ł\nsince=2026-01-01T00:00:00.000Z\npark=30\nparked=1\n';
    const files = [
      '',
      ' \n',
      text,
      `${text}pid=7\n`,
      text.replace('30', '99999'),
      text.replace('30', '-1'),
      text.replace('30', '+5x'),
      text.replace('42', ' 12abc').replace('parked=1', 'parked=true'),
      'pid=0\n=x\nnonsense',
      'pid=x\r\nowner= a \r\n',
      'token=ab\npid=12\nowner=\nsince=\nttl=60\n',
      'token=ab\npid=-3\nowner=AWM-1 x\nsince=2026-01-01T00:00:00Z\nttl=0x10\n',
      'token=\npid=1',
      'token=t',
    ];
    add('parseTicket', ...files.map((f) => [f]));
    add('parseOwner', ...files.map((f) => [f]));
    add('describeOwner', ...files.map((f) => [f]));
    const owners = [
      '',
      ' a\tb\u0007c ',
      'x'.repeat(300),
      'a\u0085b\u00a0c\ufeffd',
      `${'x'.repeat(198)}ab😀`,
      '😀\u007f',
    ];
    add('cleanOwner', ...owners.map((o) => [o]));
    for (const owner of owners) {
      add('formatTicket', [{ pid: 42, owner, since: 's', park: 30, parked: true }]);
      add('holderArgs', [{ lock: '/l', token: 'ab', waitSec: 7, ttlSec: 60, owner, waiterPid: '42' }]);
    }
    add('formatTicket', [{ pid: 1, since: 's' }]);
    const now = 1_000_000;
    for (const parked of [true, false])
      for (const pid of [1, 2, null])
        for (const age of [0, 19_999, 20_000, 59_999.5, 60_000, -5])
          add('ticketState', [{ pid, park: 60, parked }, now, now - age]);
    add('ticketState', [null, now, now]);
    const queue = (states) =>
      states.map((state, i) => ({
        name: `0000000000000${3 - i}-a`,
        position: i + 1,
        state,
        owner: i ? 'A' : '',
        since: i ? 's' : null,
      }));
    for (const states of [
      [],
      ['waiting'],
      ['parked', 'parked', 'parked'],
      ['waiting', 'parked', 'waiting'],
      ['parked', 'waiting', 'parked'],
    ]) {
      add('describeQueue', [queue(states)]);
      for (const n of [1, 2, 3, 4]) {
        for (const free of [true, false]) add('mayTry', [queue(states), `0000000000000${n}-a`, free]);
        add('onlyParkedAhead', [queue(states), `0000000000000${n}-a`]);
      }
    }
    const t = Date.parse('2026-01-01T00:00:00Z');
    for (const sec of [-5, 0, 45.9, 59, 60, 185, 3599, 3600, 7620, 360000])
      add('formatAge', ['2026-01-01T00:00:00Z', t + sec * 1000]);
    add('formatAge', ['a', t], ['', t]);
    const leases = ['merge-deploy', 'a', '', 'Bad', '-a', 'a b', 'a.b_c-9', 'a'.repeat(64), 'a'.repeat(65), 'a\n'];
    add('isLeaseName', ...leases.map((n) => [n]));
    add('clampLeaseTtl', [1], [10], [60], [7200], [99999], [-4]);
    const tokens = [
      'lease:P1:A_b-c:merge-deploy',
      'a1b2c3',
      '',
      'lease:P:A',
      'lease::A:x',
      'xlease:P:A:n',
      'lease:P:A b:n',
    ];
    add('parseLeaseToken', ...[...tokens, ...leases.map((n) => `lease:P:A:${n}`), 'lease:P:A:n:m'].map((s) => [s]));
    const holders = [
      null,
      { agentId: 'B', acquiredAt: 's', expiresAt: 'e' },
      { agentId: 'A', agent: { name: 'alice' }, taskKey: 'AWM-1', note: 'T', acquiredAt: 's', expiresAt: null },
      { agent: { name: '' }, taskKey: '', note: null },
    ];
    add('describeLeaseHolder', ...holders.map((h) => [h]));
    const waiters = [
      { position: 1, agentId: 'B', taskKey: 'AWM-2', enqueuedAt: 'x' },
      { position: 2, agent: { name: 'carol' } },
    ];
    add('describeLeaseQueue', [null], [[]], [waiters]);
    for (const holder of holders)
      for (const position of [0, 2, null])
        add('describeLeaseBusy', [{ name: 'merge-deploy', holder, queue: waiters }, position, 5]);
    add('describeLeaseBusy', [{ name: 'n', holder: null }, 1, 0]);
    const date = 'Thu, 01 Jan 2026 00:00:20 GMT';
    for (const retryAfter of [
      null,
      '30',
      '1',
      ' 7 ',
      '',
      'junk',
      '3600',
      '-5',
      '1e2',
      'Infinity',
      date,
      '2026-01-01T00:00:30Z',
    ])
      for (const leftMs of [180000, 1000, 0, -5])
        for (const failures of [1, 4, 5, 40]) add('renewRetryMs', [{ failures, retryAfter, leftMs, now: t }]);
    const numbers = [
      '',
      ' ',
      '5',
      ' 5 ',
      '+5',
      '-5',
      '--5',
      '5.',
      '.5',
      '.',
      '1e3',
      '1e',
      '0x10',
      '-0x10',
      '0x',
      '0x+5',
      '0b11',
      '0o17',
      '1_0',
      'inf',
      'nan',
      'NaN',
      'Infinity',
      '5a',
      '１',
    ];
    add('Number', ...numbers.map((n) => [n]));

    const node = calls.map(([name, args]) => plain(js[name](...args)));
    const { value: rust } = await viaRust('lockAll', [calls]);
    calls.forEach((c, i) => {
      // a lone surrogate reaches a file or a terminal as U+FFFD
      const written = JSON.parse(JSON.stringify(node[i]).replace(/\\ud[89a-f][0-9a-f]{2}/gi, '\ufffd'));
      expect(rust[i], JSON.stringify(c)).toEqual(written);
    });
  });
});

describe.skipIf(!PROBE)('numberedLinePatterns', () => {
  it('a pattern means what it means in JavaScript, or is refused', async () => {
    const same = [
      'PROTOCOL_VERSION',
      '^\\s*"version":\\s*"\\d+\\.\\d+\\.\\d+"',
      '^export const [A-Z_]+ = \\d+;$',
      '\\bversion\\b',
      '\\Bersion',
      'a.b',
      '^.$',
      '^..$',
      '^.{2,3}$',
      '^\\w+$',
      '^\\W+$',
      '^\\S+$',
      '^\\D+$',
      '^[\\w-.]+$',
      '^[\\s\\S]$',
      '[^\\S\\n]',
      '[a-]',
      '[-a]x',
      '[\\]\\-x]+$',
      '[^]',
      '^[^a]{2}$',
      '[\\b]',
      '[&&]',
      '[[:alpha:]]',
      '[a&&b~~]',
      '[😀]',
      '^[^x]$',
      '[\\u0080-\\uffff]',
      '[\\ud800-\\udfff]',
      '\\u0061',
      '\\x61',
      '\\xg',
      '\\u{61}',
      '\\u12',
      '\\0',
      '\\t|\\v|\\f|\\r',
      '\\a',
      '\\z',
      '\\A',
      '\\<',
      '\\/',
      '\\-',
      '\\_',
      '\\ł',
      'a{',
      'a{,3}',
      'a{2',
      '{',
      '}',
      ']',
      'x{a}',
      '^a{2}$',
      '^a{1,}?$',
      '^(a|b)+$',
      '^(?:ab)*$',
      '(?<ver>\\d+)\\.',
      '(a*)*b',
      '(|a)+',
      'a||b',
      '()',
      '^$',
      'x*',
      'a+?b??',
      '(?:^|,)v',
      '$',
      'ŁÓ',
      '# x',
    ];
    const invalid = [
      '(',
      ')',
      '[',
      '[a',
      '\\',
      '*',
      '+a',
      'a**',
      'a+*',
      'a???',
      '^*',
      'a|*',
      '(*a)',
      '{2}',
      'a{2}{3}',
      '\\b+',
      'a{3,2}',
      '[b-a]',
      '[a&&b~~c--]',
      '(?i)a',
      '(?P<n>a)',
      '(?<n>a)(?<n>b)',
      '(?<1>a)',
      '(?',
      '(?x',
    ];
    // Valid in JavaScript, but regex-lite cannot do it (or `\p` without `u`, which would silently never match).
    const refused = [
      '(?=a)',
      '(?!a)b',
      '(?<=a)b',
      '(?<!a)b',
      '(a)\\1',
      '\\p{L}',
      '[\\p{L}]',
      '\\P{L}',
      '\\k<a>',
      '\\07',
      '\\ca',
      '[]',
    ];
    const texts = [
      '',
      ' ',
      'a',
      'aa',
      'aab',
      'ab',
      'a\u00a0b',
      'a\nb',
      '\u2028',
      '\r',
      '\ufeff',
      '\u0085',
      '😀',
      'a😀',
      'ł',
      '１',
      '-',
      'a-b.c',
      '&',
      ':',
      '[',
      ']',
      'a{2',
      '{,3}',
      '{',
      'p{L}',
      'x',
      'xg',
      'u12',
      'uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu',
      'z',
      'A',
      '<',
      '/',
      '\\',
      '_',
      '\u0000',
      '\u0008',
      '\t',
      'ŁÓDŹ',
      ' version',
      'conversion',
      '  "version": "1.20.3",',
      'export const PROTOCOL_VERSION = 60;',
      'x{a}',
      '# x',
      ',v',
    ];
    const { value: rust } = await viaRust('regexAll', [[...same, ...invalid, ...refused], texts]);
    same.forEach((p, i) => {
      expect(rust[i], p).toEqual(texts.map((t) => new RegExp(p).test(t)));
    });
    for (const p of invalid) expect(() => new RegExp(p), p).toThrow();
    expect(rust.slice(same.length)).toEqual([...invalid, ...refused].map(() => null));
  });
});

describe.skipIf(!PROBE || !HAS_GIT)('need.mjs', () => {
  let r;
  beforeAll(() => {
    r = makeRepo();
    r.write('src/ver.js', 'const V = 1;\nconst a = 1;\n');
    r.write('src/ż [x].js', 'V\n');
    r.commit('2026-01-01T10:00:00Z', 'one');
    r.run('branch', '-M', 'main');
    r.run('checkout', '-q', '-b', 'work');
    r.write('src/ver.js', `const V = 2; ${'😀'.repeat(200)}\nconst a = 2;\n`);
    r.write('src/ż [x].js', '\u00a0W\n');
    r.write('db/1.sql', '++ V\n');
    r.run('mv', 'src/ver.js', 'src/ver2.js');
    r.commit('2026-01-02T10:00:00Z', 'two');
  });
  afterAll(() => rmSync(r.base, { recursive: true, force: true }));

  it('the same answer for every configuration and base; what cannot be judged is an error', async () => {
    const line = (file, pattern) => [{ file, pattern }];
    const configs = [
      undefined,
      'not json',
      {},
      { numberedPaths: null },
      { numberedPaths: [] },
      { numberedPaths: 'db/**' },
      { numberedPaths: ['db/**', ''] },
      { numberedPaths: ['db/**'] },
      { numberedPaths: ['src/*.js'], numberedLinePatterns: null },
      { numberedPaths: ['none'], numberedLinePatterns: [{ file: '*.js' }] },
      { numberedPaths: ['none'], numberedLinePatterns: ['x'] },
      { numberedPaths: ['none'], numberedLinePatterns: line('*.js', '\\bV\\b') },
      { numberedPaths: ['none'], numberedLinePatterns: line('src/ż*.js', '^\\sW$') },
      { numberedPaths: ['none'], numberedLinePatterns: line('db/*', '^\\+\\+ V') },
      { numberedPaths: ['none'], numberedLinePatterns: line('*.js', 'nowhere') },
      { numberedPaths: ['none'], numberedLinePatterns: line('none', '(') },
    ];
    const seen = new Set();
    for (const config of configs) {
      if (config !== undefined)
        r.write('.claude/awm.json', typeof config === 'string' ? config : JSON.stringify(config));
      for (const base of config?.numberedPaths ? ['main', undefined, 'nope', '--help'] : ['main']) {
        let node;
        try {
          node = { value: plain(leaseNeed({ cwd: r.repo, base })) };
          node.value.reasons = node.value.reasons.map((s) => Buffer.from(s).toString());
        } catch (err) {
          node = { error: err.message };
        }
        const rust = await viaRust('leaseNeed', base === undefined ? [r.repo] : [r.repo, base]);
        const label = JSON.stringify([config, base]);
        if (node.error?.startsWith('Invalid regular expression')) {
          expect(rust.error, label).toContain('Invalid regular expression: /(/: ');
        } else expect(rust, label).toEqual(node);
        seen.add(node.error ? 'error' : node.value.needed);
      }
    }
    expect(seen).toEqual(new Set([true, false, 'error']));
    expect(await viaRust('leaseNeed', [r.base])).toEqual({ error: 'not a git repository' });
    // JavaScript could judge by these, the client cannot: never "not needed".
    for (const pattern of ['(?<!x)nowhere', '\\p{Lu}nowhere']) {
      r.write(
        '.claude/awm.json',
        JSON.stringify({ numberedPaths: ['none'], numberedLinePatterns: line('*.js', pattern) }),
      );
      expect((await viaRust('leaseNeed', [r.repo, 'main'])).error).toContain('Invalid regular expression');
    }
  }, 60_000);
});

describe.skipIf(!PROBE)('park.mjs', () => {
  let home;
  let env;
  const both = async (name, args = [], more = {}) => {
    const opts = { env: { ...env, ...more } };
    const node = await viaNode(HELPER, name, args, opts);
    const rust = await viaRust(name, args, opts);
    return { node, rust };
  };
  const same = async (...args) => {
    const { node, rust } = await both(...args);
    expect(rust, JSON.stringify(args).slice(0, 300)).toEqual(node);
    return node.value;
  };
  const put = (path, value) => {
    mkdirSync(join(home, 'sessions', path, '..'), { recursive: true });
    writeFileSync(join(home, 'sessions', path), typeof value === 'string' ? value : JSON.stringify(value));
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'awm-client-lock-'));
    env = { AWM_HOME: home, HOME: home, AWM_URL: 'http://127.0.0.1:9' };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('redactor: every name, separator and value form, alone and combined', async () => {
    const names = [
      '--password',
      '--api-key',
      '--x',
      '--',
      '---token',
      '"--token"',
      'x--token',
      'password',
      'NAME_SECRET',
      'Monkey',
      'nothing',
      '"api_key"',
      "'token'",
      '\\"token\\"',
      '\\\\"token',
      'Authorization',
      'xauthorization',
      '"Authorization"',
      "'authorization'",
      '\\"Authorization\\"',
      'Bearer',
      'bearers',
      'auth: password',
      'password: token',
      'auth : secret',
      '--token password',
      'Bearer password',
      '--token Bearer',
      'token: Bearer',
      'password: --token',
      'bearer --token',
      'key: --secret',
      '{"auth": {"password"',
      'łtoken',
      '://',
      'https://user:',
      '-----BEGIN KEY-----',
    ];
    const seps = [
      '',
      ' ',
      '=',
      ':',
      ' = ',
      ' : ',
      ' =',
      '= ',
      ': ',
      ':=',
      ' := ',
      ' => ',
      '==',
      '\n',
      ':\n ',
      '\u00a0',
      '\u0085',
      ' [(',
    ];
    const values = [
      '',
      'V1',
      'V1 V2',
      '"V1 V2" V3',
      "'V1 V2' V3",
      '"V1 V2',
      "'V1\nV2",
      'a"V1 V2"b V3',
      '"V1\\" V2" V3',
      '\\"V1 V2\\" V3',
      '-V1 V2',
      '--V1 V2',
      '-- V1',
      '-',
      '- V1',
      '-"V1 V2" V3',
      '-\u00a0V1 key=V2',
      '--key V1 V2',
      'x: V1 V2',
      '"x": V1 V2',
      '"x: V1 V2" V3',
      '{"x": "V1 V2"} V3',
      'ApiKey V1 V2\nV3',
      'Digest a="V1", b="V2"',
      'V1@host/x V2',
      'V1&V2=V3',
      '😀V1 V2',
      '=V1',
      '\nV1',
      'V1\n-----END KEY----- V2',
    ];
    const texts = names.flatMap((n) => seps.flatMap((s) => values.map((v) => `run ${n}${s}${v}`)));
    // Every pair of values, each with a name: what one match leaves to the next.
    for (const a of values)
      for (const b of values) texts.push(`key=${a} --token ${b}`, `${a} bearer ${b}`, `token:${a}token:${b}`);
    // Random strings of the patterns' own characters.
    const parts = [
      'token',
      'key',
      'auth',
      'bearer',
      'authorization',
      'x',
      '-',
      '--',
      ' ',
      '=',
      ':',
      '>',
      '"',
      "'",
      '\\',
      '\n',
      '{',
      '(',
      '[',
      '://',
      '@',
      '/',
      '.',
      '-----BEGIN ',
      '-----END ',
      '-----',
      'ł',
      '\u00a0',
      '_',
    ];
    let seed = 917;
    const random = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    for (let i = 0; i < 20_000; i++)
      texts.push(Array.from({ length: 2 + random(14) }, () => parts[random(parts.length)]).join(''));
    // Long ones, each of a few parts only, so that chains of names grow long.
    const long = [];
    for (let i = 0; i < 300; i++) {
      const few = Array.from({ length: 2 + random(6) }, () => parts[random(parts.length)]);
      long.push(Array.from({ length: 1500 }, () => few[random(few.length)]).join(''));
    }

    const masked = [];
    const chunks = [];
    for (let i = 0; i < texts.length; i += 2000) chunks.push(texts.slice(i, i + 2000));
    for (let i = 0; i < long.length; i += 4) chunks.push(long.slice(i, i + 4)); // the limit of one argument
    for (const chunk of chunks) {
      const { node, rust } = await both('redactAll', ['', {}, chunk]);
      chunk.forEach((t, j) => {
        if (rust.value[j] !== node.value[j]) expect(rust.value[j], JSON.stringify(t)).toBe(node.value[j]);
        masked.push(node.value[j] !== t);
      });
    }
    expect(masked.filter(Boolean).length).toBeGreaterThan(texts.length / 2);
  }, 240_000);

  it('redactor: known secrets from every source, long and cut text', async () => {
    put('s1.json', { agentId: 'A', agentSecret: 'fromState' });
    writeFileSync(join(home, 'token'), ' fromTokenFile\n');
    const texts = [
      'a fromState b fromTokenFile c fromEnv d fromMapping e own f fromApiToken',
      '$& $1 own*own',
      `${'x'.repeat(19_990)} own own own`,
      `${'x'.repeat(19_999)}😀`,
      `password: "${'a b '.repeat(8000)}`,
    ];
    for (const agent of ['', 'A', 'A.own', 'B'])
      for (const mapping of [{}, { sessionId: 's1' }, { secrets: ['fromMapping', 'own', '', 12] }])
        for (const more of [{}, { AWM_AGENT_SECRET: ' fromEnv ', AWM_TOKEN: 'fromApiToken' }]) {
          const out = await same('redactAll', [agent, mapping, texts], more);
          if (agent === 'A.own') expect(out[0]).not.toContain('own');
        }
  }, 60_000);

  // On purpose not as in Node, which masks a token only after a name.
  it('redactor: a bare token is masked', async () => {
    const tokens = [
      `ghp_${'a1B2c3'.repeat(6)}`,
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_nature-123',
      'AKIAABCDEFGHIJKLMNOP',
    ];
    const { value } = await viaRust('redactAll', ['', {}, tokens.map((t) => `error: push with ${t} failed`)]);
    expect(value).toEqual(tokens.map(() => 'error: push with *** failed'));
  });

  it('redactor: stays fast on long input', async () => {
    const units = [
      'a',
      'key',
      '-',
      'a.',
      ' ',
      '://',
      '"',
      "'",
      '\\"',
      'key: ',
      '{',
      '--key ',
      'authorization: "',
      '--key = ',
      'key = ',
      'bearer ',
      'bearer = ',
      'bearer: x: ',
      'bearer = --',
      '--key:= ',
      '--key "key": ',
      '--key = [{(x = ',
      '--key ::::= ',
      'key : "',
      'key\\\\',
      'key = "a" ',
      '://a@',
      '://@',
      'authorization ',
      'authorization: ',
      'authorization:\n',
      '-----BEGIN -----END ',
      '-----BEGIN -----END -----',
      '=',
      ':',
      '\\',
      '-----BEGIN ',
      '-----BEGIN A-----\n',
      'x: ',
      '"x": ',
    ];
    for (const u of units) {
      const long = u.repeat(Math.ceil(25_000 / u.length));
      for (const text of [long, `authorization --key ${long}`, `${long}--`]) {
        await same('redactAll', ['', {}, [text]]);
        const start = performance.now();
        await viaRust('redactAll', ['', {}, [text]]);
        expect(performance.now() - start, u).toBeLessThan(1000); // a debug build, the start of the process included
      }
    }
  }, 90_000);

  it('findAgent: the best mapping and every secret', async () => {
    expect(await same('findAgent', ['A'])).toEqual({ secrets: [] });
    const at = (path, sec) => utimesSync(join(home, 'sessions', path), sec, sec);
    put('s1.json', { agentId: 'A', agentSecret: 'x1' });
    put('s.2.json', { agentId: 'A', agentSecret: 'x2' });
    put('bad.json', '{');
    put('list.json', [1]);
    put('other.json', { agentId: 'B', agentSecret: 'no' });
    put('.json', { agentId: 'A', agentSecret: 'no' });
    at('s1.json', 100);
    at('s.2.json', 200);
    expect(await same('findAgent', ['A.secret'])).toEqual({ sessionId: 's.2', secrets: ['x2', 'x1'] });
    put('s1.creds/h1.json', { agentId: 'A', agentSecret: 'x3', taskId: 'no' });
    put('s1.creds/h1.step.json', { taskId: 'T1', subtaskId: 'S1', agentId: 'A' });
    put('s1.creds/h2.json', { agentId: 'A' });
    at('s1.creds/h1.json', 50);
    at('s1.creds/h2.json', 40);
    expect(await same('findAgent', ['A'])).toMatchObject({ harnessAgentId: 'h1', taskId: 'T1', subtaskId: 'S1' });
    put('s3.subagents/h3.json', { agentId: 'A', taskId: 'T3', agentSecret: 'x1' });
    put('s3.subagents/h3.txt', { agentId: 'A' });
    at('s3.subagents/h3.json', 10);
    const best = await same('findAgent', ['A']);
    expect(best).toMatchObject({ sessionId: 's3', harnessAgentId: 'h3', taskId: 'T3' });
    expect(new Set(best.secrets)).toEqual(new Set(['x1', 'x2', 'x3']));
  }, 30_000);

  it('the wait marker: taken, held by the other side, dead, junk', async () => {
    const marker = join(home, 'sessions', 'A.wait');
    // released, or left behind by a process that ended: the next one takes it over
    const release = async (release) => {
      for (const via of [(...a) => viaNode(HELPER, ...a), viaRust, (...a) => viaNode(HELPER, ...a)]) {
        expect((await via('claimWait', ['A.secret', release], { env })).value).toEqual([0, true]);
        expect(existsSync(marker)).toBe(!release);
      }
    };
    await release(true);
    await release(false);
    rmSync(marker);
    for (const text of [
      String(process.pid),
      ` ${process.pid}\n`,
      '1',
      '0',
      '-1',
      'x',
      '',
      '1.5',
      '99999999999',
      '4194304999',
    ])
      for (const name of ['liveWait', 'claimWait']) {
        writeFileSync(marker, text);
        const node = await viaNode(HELPER, name, ['A'], { env });
        writeFileSync(marker, text);
        expect(await viaRust(name, ['A'], { env }), `${name} ${JSON.stringify(text)}`).toEqual(node);
      }
    writeFileSync(marker, String(process.pid));
    await same('releaseWait', ['A']);
    expect(readFileSync(marker, 'utf8')).toBe(String(process.pid));
  }, 30_000);

  it('park and beat: the same requests in the same order, the same stderr line', async () => {
    const requests = [];
    let answer = () => [200, {}];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const headers = Object.fromEntries(
          Object.entries(req.headers).filter(([k]) => /^x-awm|^auth|^content-type/.test(k)),
        );
        requests.push([req.method, req.url, headers, raw]);
        const [status, body] = answer(req);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    env.AWM_URL = `http://127.0.0.1:${server.address().port}`;
    const both = async (name, args) => {
      const run = async (via) => {
        requests.length = 0;
        const out = await via(name, args, { env });
        return { out, requests: [...requests] };
      };
      const node = await run((...a) => viaNode(HELPER, ...a));
      expect(await run(viaRust), JSON.stringify(args)).toEqual(node);
      return node.requests;
    };
    try {
      const mapping = { sessionId: 's1', harnessAgentId: 'h1', taskId: 'T1', subtaskId: 'S1', secrets: ['hidden'] };
      const base = {
        agent: 'A.own',
        mapping,
        kind: 'command',
        target: ' npm  run\nx --token hidden ',
        deadline: 1798570431001,
      };
      const [first] = await both('parkAndEnd', [base]);
      expect(first[0]).toBe('PUT');
      expect(JSON.stringify(first[3])).not.toContain('hidden');
      for (const more of [
        { task: 'T1' },
        { task: 'T2' },
        { task: 'T2', subtask: 'S2' },
        { mapping: {}, task: 'AWM 1/2' },
        { mapping: {} },
        { agent: '' },
        { target: '' },
        { target: 'x'.repeat(600), resume: `password=a ${'y'.repeat(3000)}` },
        { mapping: { taskId: 'T1' } },
      ])
        await both('parkAndEnd', [{ ...base, ...more }]);
      answer = (req) => [200, req.method === 'GET' ? { id: 'T1' } : {}];
      const byKey = await both('parkAndEnd', [{ ...base, task: 'AWM-1' }]);
      expect(byKey.map((r) => r[0])).toEqual(['GET', 'PUT', 'DELETE']);
      expect(byKey[1][3]).toContain('"subtaskId":"S1"');
      answer = () => [404, { error: 'no  route for hidden' }];
      expect(await both('parkAndEnd', [base])).toHaveLength(1);
      expect(await both('beat', ['A.own', 's1'])).toHaveLength(1);
      answer = () => [200, { pauseRequested: true }];
      await both('beat', ['A', '']);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 60_000);
});

// --- One lock, two clients ---

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'awm-lock.mjs');
const BIN = process.env.AWM_CLIENT_BIN ? resolve(process.env.AWM_CLIENT_BIN) : '';
const NODE = [process.execPath, SCRIPT];
const RUST = [BIN, 'awm-lock'];
const hasFlock = spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!BIN)('Node and Rust on one lock', () => {
  let dir;
  let env;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'awm-client-lock-'));
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AWM_')));
    env = {
      ...clean,
      AWM_HOME: dir,
      AWM_URL: 'http://127.0.0.1:9',
      AWM_LOCK_RETRY_MS: '0',
      CLAUDE_PLUGIN_ROOT: resolve(import.meta.dirname, '..'),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run([exe, script], args, more = {}, onChild) {
    return new Promise((done) => {
      const child = spawn(exe, [script, ...args], {
        env: { ...env, ...more },
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      onChild?.(child);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => done({ code, stdout, stderr }));
    });
  }
  async function until(pred) {
    for (let i = 0; i < 200 && !(await pred()); i++) await sleep(50);
    expect(await pred()).toBe(true);
  }

  it.skipIf(!hasFlock).each([
    ['Node, released by Rust', NODE, RUST],
    ['Rust, released by Node', RUST, NODE],
  ])(
    'file lock: taken by %s; both queue on it in order',
    async (_, a, b) => {
      const lock = join(dir, 'm.lock');
      const file = ['--local', '--lock', lock];
      const took = await run(a, ['acquire', ...file, '--owner', 'A', '--json']);
      expect(took.code, took.stderr).toBe(0);
      const { token, ...shown } = JSON.parse(took.stdout);
      expect(Object.keys(shown)).toEqual(['held', 'mode', 'lock', 'pid', 'owner', 'since', 'ttl', 'release']);
      expect(shown.release).toBe(`node "${SCRIPT}" release --token ${token} --lock "${lock}"`);

      const queue = () =>
        JSON.parse(spawnSync(b[0], [b[1], 'status', ...file, '--json'], { env, cwd: dir, encoding: 'utf8' }).stdout)
          .queue;
      // parked by one side, its place taken over by the other
      expect((await run(a, ['acquire', ...file, '--owner', 'P', '--wait', '0'])).code).toBe(3);
      const second = run(b, ['acquire', ...file, '--owner', 'Q', '--wait', '20', '--json']);
      await until(() => queue().length === 2);
      const first = run(b, ['acquire', ...file, '--owner', 'P', '--wait', '20', '--json']);
      await until(() => queue().every((e) => e.state === 'waiting'));
      expect(queue().map((e) => e.owner)).toEqual(['P', 'Q']);
      for (const args of [
        ['status', ...file],
        ['status', ...file, '--owner', 'Q'],
        ['status', ...file, '--json'],
        ['release', ...file, '--token', 'x'],
      ]) {
        const [node, rust] = [await run(NODE, args), await run(RUST, args)];
        const age = (r) => ({ ...r, stdout: r.stdout.replace(/age=\d+s/, 'age=') });
        expect(age(rust), args.join(' ')).toEqual(age(node));
      }

      for (const [waiter, by] of [
        [null, b],
        [first, a],
        [second, a],
      ]) {
        const held = waiter ? JSON.parse((await waiter).stdout).token : token;
        const released = await run(by, ['release', ...file, '--token', held]);
        expect(released, released.stderr).toMatchObject({ code: 0, stdout: `released ${lock} (token ${held})\n` });
      }
      expect(readdirSync(dir).sort()).toEqual(['m.lock', 'm.lock.queue']);
      expect(readdirSync(`${lock}.queue`)).toEqual([]);
    },
    60_000,
  );

  it.skipIf(!hasFlock || process.platform === 'win32')(
    'file lock (Rust only): a private queue directory, no link or file planted under a known name is used',
    async () => {
      const lock = join(dir, 'p.lock');
      const file = ['--local', '--lock', lock];
      const victim = join(dir, 'victim');
      mkdirSync(victim);
      for (const plant of [() => symlinkSync(victim, `${lock}.queue`), () => writeFileSync(`${lock}.queue`, '')]) {
        plant();
        const refused = await run(RUST, ['acquire', ...file, '--wait', '0']);
        expect(refused).toMatchObject({ code: 2, stdout: '' });
        expect(refused.stderr).toContain(`${lock}.queue is a link or a file, not a directory`);
        rmSync(`${lock}.queue`);
      }
      expect(readdirSync(victim)).toEqual([]);

      const { token } = JSON.parse((await run(RUST, ['acquire', ...file, '--json'])).stdout);
      expect(statSync(`${lock}.queue`).mode & 0o777).toBe(0o700);
      // both sides queue in that directory, and a dangling link at the release file is not written through
      expect((await run(NODE, ['acquire', ...file, '--owner', 'N', '--wait', '0'])).code).toBe(3);
      expect((await run(RUST, ['acquire', ...file, '--owner', 'R', '--wait', '0'])).code).toBe(3);
      const status = JSON.parse((await run(NODE, ['status', ...file, '--json'])).stdout);
      expect(status.queue.map((e) => e.owner)).toEqual(['N', 'R']);
      symlinkSync(join(victim, 'made'), `${lock}.release.${token}`);
      const stuck = run(RUST, ['release', ...file, '--token', token]);
      await sleep(1500);
      expect(readdirSync(victim)).toEqual([]);
      writeFileSync(join(victim, 'made'), ''); // the link now leads somewhere: the holder ends
      expect((await stuck).code).toBe(0);
    },
    60_000,
  );

  it.skipIf(!hasFlock || process.platform === 'win32')(
    'SIGTERM in the file queue: 130, the place parked, no holder left',
    async () => {
      for (const who of [NODE, RUST]) {
        const lock = join(dir, `s${who === RUST}.lock`);
        const file = ['--local', '--lock', lock];
        const { token } = JSON.parse((await run(NODE, ['acquire', ...file, '--json'])).stdout);
        let child;
        const waiting = run(who, ['acquire', ...file, '--owner', 'W', '--wait', '20'], {}, (c) => (child = c));
        const holders = () => spawnSync('pgrep', ['-f', `flock -w .* ${lock} sh`]).status === 0;
        await until(() => existsSync(`${lock}.queue`) && readdirSync(`${lock}.queue`).length === 1 && holders());
        child.kill('SIGTERM');
        expect(await waiting).toMatchObject({ code: 130, stdout: '' });
        expect(readFileSync(join(`${lock}.queue`, readdirSync(`${lock}.queue`)[0]), 'utf8')).toContain('parked=1');
        expect((await run(NODE, ['release', ...file, '--token', token])).code).toBe(0);
        await until(() => !holders());
      }
    },
    60_000,
  );

  it('server lease: the same requests and output for every command; taken by one, renewed and released by the other', async () => {
    const requests = [];
    let holder = null;
    let answer = null;
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const headers = Object.fromEntries(
          Object.entries(req.headers).filter(([k]) => /^x-awm|^auth|^content-type/.test(k)),
        );
        requests.push([req.method, req.url, headers, raw]);
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (answer) return send(...answer);
        const agentId = req.headers['x-awm-agent-id'];
        const state = () => ({ name: 'merge-deploy', holder, queue: [] });
        const mine = holder?.agentId === agentId;
        const body = raw ? JSON.parse(raw) : {};
        if (/^\/api\/agents\/[^/]+$/.test(req.url)) return send(200, { projectId: 'P1' });
        if (req.url.endsWith('/leases')) return send(200, { leases: holder ? [state()] : [] });
        if (req.url.endsWith('/acquire')) {
          if (holder && !mine) return send(200, { acquired: false, state: state(), position: 1 });
          holder = { agentId, acquiredAt: 'a', expiresAt: 'e', ttlSeconds: body.ttlSeconds };
          return send(200, { acquired: true, state: state() });
        }
        if (req.url.endsWith('/renew')) {
          if (!mine) return send(409, { error: 'not yours' });
          holder.ttlSeconds = body.ttlSeconds ?? holder.ttlSeconds;
          return send(200, { state: state() });
        }
        if (req.url.endsWith('/release')) {
          if (mine) holder = null;
          return send(200, { released: mine, state: state() });
        }
        send(200, {});
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    env.AWM_URL = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const [a, b] of [
        [NODE, RUST],
        [RUST, NODE],
      ]) {
        const { token } = JSON.parse((await run(a, ['acquire', '--agent', 'A.sec', '--ttl', '60', '--json'])).stdout);
        expect(token).toBe('lease:P1:A:merge-deploy');
        expect((await run(b, ['status', '--agent', 'A'])).stdout).toContain('you: holder');
        expect((await run(b, ['renew', '--token', token, '--ttl', '90'])).stdout).toContain('ttl=90s');
        expect((await run(b, ['release', '--token', token])).code).toBe(0);
        expect(holder).toBeNull();
      }
      const token = 'lease:P1:A:merge-deploy';
      const held = { agentId: 'A', acquiredAt: 'a', expiresAt: 'e', ttlSeconds: 60 };
      const other = { ...held, agentId: 'B', agent: { name: 'bob' }, taskKey: 'AWM-2', note: 'x' };
      const as = ['--agent', 'A.sec'];
      const cases = [
        [null, ['acquire', ...as, '--owner', 'ł', '--task', 'T']],
        [null, ['acquire', ...as, '--json', '--wait', '0']],
        [other, ['acquire', ...as, '--wait', '0']],
        [other, ['acquire', ...as, '--wait', '1', '--task', 'T']],
        [null, ['acquire', ...as, '--ttl', '0']],
        [null, ['acquire', ...as, '--wait', '1e1', '--ttl', '1.5']],
        [held, ['renew', '--token', token, ...as]],
        [held, ['renew', '--token', token, '--ttl', '5', '--json']],
        [other, ['renew', '--token', token]],
        [held, ['release', '--token', token, '--json', ...as]],
        [other, ['release', '--token', token]],
        [null, ['release', '--token', token]],
        [null, ['status', ...as]],
        [null, ['status', ...as, '--json', '--name', 'x']],
        [other, ['status', ...as, '--json']],
        [other, ['status', ...as]],
        [held, ['hold', '--token', token, '--pid', '0']],
        [other, ['hold', '--token', token, '--pid', String(process.pid)]],
        [null, ['hold', '--token', 'ab', '--pid', '1']],
        [null, ['renew']],
        [null, ['nope', 'x']],
        [null, ['']],
        [null, ['acquire', ...as, '--name', 'A']],
        [null, ['acquire', ...as, '--wat']],
        [null, []],
      ];
      const compare = async (args, start) => {
        const outs = [];
        for (const who of [NODE, RUST]) {
          requests.length = 0;
          holder = start && { ...start };
          const out = await run(who, args);
          const sent = requests.map(([m, u, h, body]) => [m, u, h, body.replace(/"deadline":"[^"]+"/, '')]);
          outs.push({ ...out, sent, holder });
        }
        expect(outs[1], args.join(' ')).toEqual(outs[0]);
        return outs[0];
      };
      for (const [start, args] of cases) await compare(args, start);
      // answers nobody can use
      for (const broken of [
        [200, null],
        [200, {}],
        [200, { projectId: 'P' }],
        [400, { error: 'bad' }],
        [403, {}],
        [404, {}],
      ]) {
        answer = broken;
        for (const args of [
          ['acquire', ...as, '--wait', '0'],
          ['status', ...as],
          ['renew', '--token', token],
          ['release', '--token', token],
        ]) {
          if (broken[0] === 404 && args[0] === 'acquire') continue; // takes the file lock (awm-lock.test.mjs)
          const got = [];
          for (const who of [NODE, RUST]) got.push(await run(who, [...args, '--lock', join(dir, 'fb.lock')]));
          const label = `${JSON.stringify(broken)} ${args[0]}`;
          expect(got[1].code, `${label}: ${got.map((g) => g.stderr).join('')}`).toBe(got[0].code);
        }
      }
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 90_000);
});
