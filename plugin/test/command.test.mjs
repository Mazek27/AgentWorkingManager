import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let dir;
let fake;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'awm-command-'));
  fake = join(dir, 'awm-client');
  writeFileSync(fake, '#!/bin/sh\n[ "$1" = --commands ] || exit 1\necho session-start\necho awm-doc\n');
  chmodSync(fake, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

/** The helper as a test run with this AWM_CLIENT_BIN would load it. */
async function load(bin) {
  vi.stubEnv('AWM_CLIENT_BIN', bin);
  vi.resetModules();
  return import('./helpers/command.mjs');
}

describe('command', () => {
  it('runs the script with Node by default', async () => {
    const { command, argv } = await load('');
    expect(command('/p/session-start.mjs')).toEqual([process.execPath, ['/p/session-start.mjs']]);
    expect(argv('/p/x.mjs', 'a')).toEqual([process.execPath, ['/p/x.mjs', 'a']]);
  });

  describe.skipIf(process.platform === 'win32')('with AWM_CLIENT_BIN', () => {
    it('uses the binary for a ported command and Node for the rest', async () => {
      const { command, argv } = await load(relative(process.cwd(), fake));
      expect(command('/p/session-start.mjs')).toEqual([fake, ['session-start']]);
      expect(argv('/p/awm-doc.mjs', 'get')).toEqual([fake, ['awm-doc', 'get']]);
      expect(command('/p/notify.mjs')).toEqual([process.execPath, ['/p/notify.mjs']]);
    });

    it('throws for a binary that cannot be started or does not answer', async () => {
      const missing = await load(join(dir, 'no-such-binary'));
      expect(() => missing.command('/p/notify.mjs')).toThrow(/--commands failed/);
      const failing = await load('/bin/false');
      expect(() => failing.command('/p/notify.mjs')).toThrow(/--commands failed/);
      const chatty = await load('/bin/echo');
      expect(() => chatty.command('/p/notify.mjs')).toThrow(/--commands failed/);
    });
  });
});
