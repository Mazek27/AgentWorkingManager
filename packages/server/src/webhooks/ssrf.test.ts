import type { LookupAddress } from 'node:dns';
import { describe, expect, it } from 'vitest';
import {
  BlockedAddressError,
  blockedReason,
  embeddedIPv4,
  guardedLookup,
  parseIPv6,
  staticUrlProblem,
  type WebhookPolicy,
} from './ssrf.js';

const strict: WebhookPolicy = { allowPrivate: false, selfPort: 4000 };
const lan: WebhookPolicy = { allowPrivate: true, selfPort: 4000 };

describe('blockedReason', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.5',
    '100.64.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254',
    'ff02::1',
    '::ffff:10.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a00:1',
    '::10.0.0.1',
  ])('blocks %s by default', (ip) => {
    expect(blockedReason(ip, 80, strict)).toMatch(/^blocked address/);
  });

  it.each(['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'])(
    'allows public %s',
    (ip) => {
      expect(blockedReason(ip, 443, strict)).toBeNull();
    },
  );

  it('allowPrivate permits private / loopback, but not link-local, metadata or AWM own port', () => {
    expect(blockedReason('192.168.1.5', 80, lan)).toBeNull();
    expect(blockedReason('127.0.0.1', 8080, lan)).toBeNull();
    expect(blockedReason('::1', 8080, lan)).toBeNull();
    expect(blockedReason('169.254.169.254', 80, lan)).toMatch(/blocked/);
    expect(blockedReason('fe80::1', 80, lan)).toMatch(/blocked/);
    expect(blockedReason('100.100.100.200', 80, lan)).toMatch(/blocked/);
    expect(blockedReason('127.0.0.1', 4000, lan)).toMatch(/own port/);
    expect(blockedReason('::ffff:127.0.0.1', 4000, lan)).toMatch(/own port/);
    expect(blockedReason('8.8.8.8', 4000, lan)).toBeNull();
  });

  it('rejects non-IP input', () => {
    expect(blockedReason('example.com', 80, strict)).toMatch(/not an IP/);
  });
});

describe('IPv6 helpers', () => {
  it('parses compressed, full and dotted forms', () => {
    expect(parseIPv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6('2001:db8::8:800:200c:417a')).toEqual([0x2001, 0xdb8, 0, 0, 8, 0x800, 0x200c, 0x417a]);
    expect(parseIPv6('::ffff:1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
    expect(parseIPv6('fe80::1%eth0')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6('1::2::3')).toBeNull();
    expect(parseIPv6('12345::')).toBeNull();
  });

  it('extracts embedded IPv4 of mapped, NAT64 and compatible addresses only', () => {
    expect(embeddedIPv4('::ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(embeddedIPv4('64:ff9b::a00:1')).toBe('10.0.0.1');
    expect(embeddedIPv4('::a00:1')).toBe('10.0.0.1');
    expect(embeddedIPv4('::1')).toBeNull();
    expect(embeddedIPv4('2001:db8::1')).toBeNull();
  });
});

describe('staticUrlProblem', () => {
  it('accepts public host names and IPs, rejects credentials, other schemes and blocked literals', () => {
    expect(staticUrlProblem('https://hooks.slack.com/services/x', strict)).toBeNull();
    expect(staticUrlProblem('http://93.184.216.34:8080/', strict)).toBeNull();
    expect(staticUrlProblem('https://a:b@example.com/', strict)).toMatch(/credentials/);
    expect(staticUrlProblem('ftp://example.com/', strict)).toMatch(/http/);
    expect(staticUrlProblem('not a url', strict)).toMatch(/Invalid/);
    expect(staticUrlProblem('http://[::1]:9/', strict)).toMatch(/blocked/);
    expect(staticUrlProblem('http://localhost/', strict)).toMatch(/private/);
    expect(staticUrlProblem('http://api.localhost./', strict)).toMatch(/private/);
    expect(staticUrlProblem('http://localhost:8080/', lan)).toBeNull();
    expect(staticUrlProblem('http://localhost:4000/api/projects', lan)).toMatch(/own port/);
    // Names are resolved (and checked) at send time.
    expect(staticUrlProblem('http://10.0.0.1.nip.io/', strict)).toBeNull();
  });
});

describe('guardedLookup', () => {
  const fakeResolve =
    (answers: LookupAddress[]) =>
    (_h: string, _o: unknown, cb: (err: NodeJS.ErrnoException | null, a: LookupAddress[]) => void) =>
      cb(null, answers);

  const run = (answers: LookupAddress[], all: boolean, policy = strict) =>
    new Promise<{ err: Error | null; address: unknown; family?: number }>((resolve) =>
      guardedLookup(policy, 443, fakeResolve(answers))('example.test', { all }, (err, address, family) =>
        resolve({ err, address, ...(family === undefined ? {} : { family }) }),
      ),
    );

  it('rejects a mixed public + private answer (any blocked address fails)', async () => {
    const r = await run(
      [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      false,
    );
    expect(r.err).toBeInstanceOf(BlockedAddressError);
    expect(r.err?.message).toMatch(/blocked address 10\.0\.0\.5.*resolved from example\.test/);
  });

  it('rejects a DNS answer with a private IP, allows it with allowPrivate', async () => {
    expect((await run([{ address: '192.168.0.10', family: 4 }], false)).err).toBeInstanceOf(BlockedAddressError);
    expect((await run([{ address: '192.168.0.10', family: 4 }], false, lan)).address).toBe('192.168.0.10');
  });

  it('returns the first address, or all of them when asked', async () => {
    const answers = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800::1', family: 6 },
    ];
    expect(await run(answers, false)).toEqual({ err: null, address: '93.184.216.34', family: 4 });
    expect((await run(answers, true)).address).toEqual(answers);
    expect((await run([], false)).err?.message).toMatch(/No address/);
  });
});
