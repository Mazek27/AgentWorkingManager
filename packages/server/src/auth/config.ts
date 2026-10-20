import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { AUTH_TOKEN_MIN_LENGTH, AUTH_TOKEN_RE } from '@awm/shared';
import { isLoopbackHost } from '../net.js';

/** Where the token came from (`disabled` = `--no-auth` / `AWM_AUTH=off`, `none` = no token on a loopback bind). */
export type AuthSource = 'flag' | 'env' | 'file' | 'generated' | 'none' | 'disabled';

export interface AuthConfig {
  /** The API token; null = no authentication. */
  token: string | null;
  source: AuthSource;
  /** Loopback peers need the token too (`AWM_TOKEN_LOOPBACK=1`); by default they are exempt. */
  requireLoopback: boolean;
  /** The token file (`$AWM_HOME/token`) that was read or written, else undefined. */
  filePath?: string;
}

/** No authentication at all (the default of `createApp`). */
export const AUTH_OFF: AuthConfig = { token: null, source: 'none', requireLoopback: false };

/** A bad configured token: the CLI prints the message and exits 1. */
export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

type Env = Record<string, string | undefined>;

/** `$AWM_HOME`, default `~/.awm` (the directory of the hook state and of the default database). */
export function awmHome(env: Env = process.env): string {
  return env.AWM_HOME || path.join(homedir(), '.awm');
}

/** `$AWM_HOME/token`. */
export const tokenFilePath = (home: string) => path.join(home, 'token');

/** A new random token: 32 bytes, base64url (43 characters). */
export const generateToken = () => randomBytes(32).toString('base64url');

/** Throws AuthConfigError unless `token` is at least 16 printable ASCII characters without spaces. */
export function validateToken(token: string, where: string): string {
  if (token.length < AUTH_TOKEN_MIN_LENGTH) {
    throw new AuthConfigError(`The token from ${where} is too short (at least ${AUTH_TOKEN_MIN_LENGTH} characters).`);
  }
  if (!AUTH_TOKEN_RE.test(token)) {
    throw new AuthConfigError(`The token from ${where} may only contain printable ASCII characters without spaces.`);
  }
  return token;
}

/** The trimmed content of the token file, or null when it is missing or blank. */
export function readTokenFile(file: string): string | null {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8').trim();
  return text === '' ? null : text;
}

/** Writes the token file (mode 0600; the mode is a no-op on Windows). */
export function writeTokenFile(file: string, token: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort (Windows, foreign owner)
  }
}

export interface ResolveAuthOptions {
  /** `--token <t>`. */
  token?: string;
  /** `--no-auth`. */
  noAuth?: boolean;
  /** Bind address: a non-loopback bind without a token generates one. */
  hostname: string;
  /** `$AWM_HOME` override (default from `env`). */
  home?: string;
  env?: Env;
}

/**
 * Token configuration of `awm serve` (CONTRACT "Authentication"). Precedence: `--no-auth` / `AWM_AUTH=off` ->
 * disabled; `--token`; `AWM_TOKEN`; the `$AWM_HOME/token` file. Without any, a non-loopback bind (or
 * `AWM_TOKEN_LOOPBACK=1`) generates a token and saves it to the file; a loopback bind runs without one.
 */
export function resolveAuth(opts: ResolveAuthOptions): AuthConfig {
  const env = opts.env ?? process.env;
  const requireLoopback = env.AWM_TOKEN_LOOPBACK === '1';
  if (opts.noAuth || env.AWM_AUTH?.trim().toLowerCase() === 'off')
    return { token: null, source: 'disabled', requireLoopback: false };
  const flag = opts.token?.trim();
  if (flag) return { token: validateToken(flag, '--token'), source: 'flag', requireLoopback };
  const fromEnv = env.AWM_TOKEN?.trim();
  if (fromEnv) return { token: validateToken(fromEnv, 'AWM_TOKEN'), source: 'env', requireLoopback };
  const filePath = tokenFilePath(opts.home ?? awmHome(env));
  const fromFile = readTokenFile(filePath);
  if (fromFile !== null) return { token: validateToken(fromFile, filePath), source: 'file', requireLoopback, filePath };
  if (isLoopbackHost(opts.hostname) && !requireLoopback) return { token: null, source: 'none', requireLoopback };
  const token = generateToken();
  writeTokenFile(filePath, token);
  return { token, source: 'generated', requireLoopback, filePath };
}
