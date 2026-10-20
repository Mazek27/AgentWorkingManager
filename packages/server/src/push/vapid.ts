import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';

/** VAPID key pair (base64url) and the contact the push services see (`mailto:` or `https:`). */
export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export const DEFAULT_VAPID_SUBJECT = 'mailto:awm@localhost';

type Env = Record<string, string | undefined>;

const isKeyPair = (v: unknown): v is { publicKey: string; privateKey: string } =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as { publicKey?: unknown }).publicKey === 'string' &&
  typeof (v as { privateKey?: unknown }).privateKey === 'string';

function readKeyFile(file: string): { publicKey: string; privateKey: string } {
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isKeyPair(data)) throw new Error(`${file} has no publicKey / privateKey`);
  return { publicKey: data.publicKey, privateKey: data.privateKey };
}

/** `vapid.json` next to the database (`~/.awm/vapid.json` by default, `/data/vapid.json` in Docker: shared by both colours). */
export const defaultVapidFile = (dbPath: string) => path.join(path.dirname(path.resolve(dbPath)), 'vapid.json');

/**
 * The server's VAPID keys (CONTRACT "Web Push"): env `AWM_VAPID_PUBLIC_KEY` + `AWM_VAPID_PRIVATE_KEY` when both are
 * set, else `file`, generated on first start (mode 0600). Two processes starting at once (blue/green) agree: the file
 * is linked into place exclusively and the loser reads the winner's keys. Subject: env `AWM_VAPID_SUBJECT`,
 * else `mailto:awm@localhost`.
 */
export function loadOrCreateVapid(file: string, env: Env = process.env): VapidKeys {
  const subject = env.AWM_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT;
  if (env.AWM_VAPID_PUBLIC_KEY && env.AWM_VAPID_PRIVATE_KEY) {
    return { publicKey: env.AWM_VAPID_PUBLIC_KEY.trim(), privateKey: env.AWM_VAPID_PRIVATE_KEY.trim(), subject };
  }
  try {
    return { ...readKeyFile(file), subject };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const keys = webpush.generateVAPIDKeys();
  mkdirSync(path.dirname(file), { recursive: true });
  // Written to a temp file, then linked into place: `link` fails when the file exists, so a reader never sees half a file.
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ publicKey: keys.publicKey, privateKey: keys.privateKey }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return { ...readKeyFile(file), subject };
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
  return { publicKey: keys.publicKey, privateKey: keys.privateKey, subject };
}
