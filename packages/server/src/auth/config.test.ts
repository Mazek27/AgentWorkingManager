import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authLogLines } from '../server.js';
import { AuthConfigError, awmHome, resolveAuth, tokenFilePath } from './config.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'awm-auth-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const FLAG = 'flag-token-0123456789';
const ENV = 'env-token-0123456789';
const FILE = 'file-token-0123456789';

describe('resolveAuth', () => {
  it('flag beats env beats file', () => {
    writeFileSync(tokenFilePath(home), `${FILE}\n`);
    const env = { AWM_TOKEN: ENV };
    expect(resolveAuth({ hostname: '0.0.0.0', home, token: FLAG, env })).toMatchObject({ token: FLAG, source: 'flag' });
    expect(resolveAuth({ hostname: '0.0.0.0', home, env })).toMatchObject({ token: ENV, source: 'env' });
    expect(resolveAuth({ hostname: '0.0.0.0', home, env: {} })).toMatchObject({
      token: FILE,
      source: 'file',
      filePath: tokenFilePath(home),
    });
    // a blank flag / env falls through
    expect(resolveAuth({ hostname: '127.0.0.1', home, token: '  ', env: { AWM_TOKEN: '' } })).toMatchObject({
      source: 'file',
    });
  });

  it('generates and persists a token for a non-loopback bind without one', () => {
    const file = tokenFilePath(path.join(home, 'nested'));
    const first = resolveAuth({ hostname: '192.168.1.20', home: path.join(home, 'nested'), env: {} });
    expect(first.source).toBe('generated');
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.filePath).toBe(file);
    expect(readFileSync(file, 'utf8').trim()).toBe(first.token);
    // the next start reuses it
    expect(resolveAuth({ hostname: '0.0.0.0', home: path.join(home, 'nested'), env: {} })).toMatchObject({
      token: first.token,
      source: 'file',
    });
  });

  it('loopback bind without token -> none; --no-auth / AWM_AUTH=off -> disabled', () => {
    expect(resolveAuth({ hostname: '127.0.0.1', home, env: {} })).toEqual({
      token: null,
      source: 'none',
      requireLoopback: false,
    });
    expect(resolveAuth({ hostname: 'localhost', home, env: {} }).token).toBeNull();
    expect(existsSync(tokenFilePath(home))).toBe(false);
    expect(resolveAuth({ hostname: '0.0.0.0', home, noAuth: true, token: FLAG, env: {} })).toEqual({
      token: null,
      source: 'disabled',
      requireLoopback: false,
    });
    expect(resolveAuth({ hostname: '0.0.0.0', home, env: { AWM_AUTH: 'off', AWM_TOKEN: ENV } }).source).toBe(
      'disabled',
    );
    expect(existsSync(tokenFilePath(home))).toBe(false);
  });

  it('AWM_TOKEN_LOOPBACK=1 requires the token on loopback too (and generates one there)', () => {
    const cfg = resolveAuth({ hostname: '127.0.0.1', home, env: { AWM_TOKEN_LOOPBACK: '1' } });
    expect(cfg).toMatchObject({ source: 'generated', requireLoopback: true });
    expect(resolveAuth({ hostname: '0.0.0.0', home, token: FLAG, env: {} }).requireLoopback).toBe(false);
  });

  it('rejects short or non-printable tokens', () => {
    expect(() => resolveAuth({ hostname: '0.0.0.0', home, token: 'short', env: {} })).toThrow(AuthConfigError);
    expect(() => resolveAuth({ hostname: '0.0.0.0', home, env: { AWM_TOKEN: 'has a space in it 123' } })).toThrow(
      /printable ASCII/,
    );
    expect(() => resolveAuth({ hostname: '0.0.0.0', home, env: { AWM_TOKEN: 'zażółć-gęślą-jaźń-1234' } })).toThrow(
      AuthConfigError,
    );
    writeFileSync(tokenFilePath(home), 'tiny');
    expect(() => resolveAuth({ hostname: '0.0.0.0', home, env: {} })).toThrow(/too short/);
  });

  it('awmHome: AWM_HOME, else ~/.awm', () => {
    expect(awmHome({ AWM_HOME: home })).toBe(home);
    expect(awmHome({})).toMatch(/\.awm$/);
  });
});

describe('authLogLines', () => {
  it('prints the token and #token= URL only when it was just generated', () => {
    const generated = authLogLines(
      { token: 'gen-token-0123456789', source: 'generated', requireLoopback: false, filePath: '/h/token' },
      '192.168.1.20',
      4000,
      'http',
      true,
    );
    expect(generated.join('\n')).toContain('http://192.168.1.20:4000/#token=gen-token-0123456789');
    const piped = authLogLines(
      { token: 'gen-token-0123456789', source: 'generated', requireLoopback: false, filePath: '/h/token' },
      '192.168.1.20',
      4000,
      'http',
      false,
    ).join('\n');
    expect(piped).not.toContain('gen-token-0123456789');
    expect(piped).toContain('/h/token');
    const file = authLogLines(
      { token: 'file-token-0123456789', source: 'file', requireLoopback: false, filePath: '/h/token' },
      '0.0.0.0',
      4000,
    );
    expect(file.join('\n')).not.toContain('file-token-0123456789');
    expect(file[0]).toBe('auth: token required for non-loopback clients (source: file, /h/token)');
    expect(authLogLines({ token: null, source: 'disabled', requireLoopback: false }, '0.0.0.0', 4000)[0]).toMatch(
      /^WARNING auth: off/,
    );
    expect(authLogLines({ token: null, source: 'none', requireLoopback: false }, '127.0.0.1', 4000)).toEqual([
      'auth: off (loopback only)',
    ]);
  });
});
