export interface MailConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string | null;
  pass: string | null;
  from: string;
}

export const DEFAULT_MAIL_FROM = 'AWM <awm@localhost>';

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new Error('AWM_SMTP_URL: user or password has invalid percent-encoding');
  }
};

/**
 * Mail settings from the environment (pure). Unset or empty AWM_SMTP_URL = null (mail off). A bad value throws an
 * Error that names the variable but never echoes the URL or the password.
 */
export function parseMailConfig(env: NodeJS.ProcessEnv | Record<string, string | undefined>): MailConfig | null {
  const raw = env.AWM_SMTP_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('AWM_SMTP_URL is not a valid URL (expected smtp://user:pass@host:587 or smtps://...)');
  }
  const secure = url.protocol === 'smtps:';
  if (!secure && url.protocol !== 'smtp:') throw new Error('AWM_SMTP_URL must use smtp:// or smtps://');
  if (!url.hostname) throw new Error('AWM_SMTP_URL has no host');
  let port = secure ? 465 : 587;
  if (url.port) {
    port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AWM_SMTP_URL has an invalid port');
  }
  const user = url.username ? decode(url.username) : null;
  const pass = url.password ? decode(url.password) : null;
  const from = env.AWM_MAIL_FROM?.trim() || DEFAULT_MAIL_FROM;
  if (/[\r\n]/.test(from)) throw new Error('AWM_MAIL_FROM must be a single line');
  return { host: url.hostname, port, secure, user, pass, from };
}

/** `host:port`, safe to log and show (no credentials). */
export function redactedSummary(cfg: MailConfig): string {
  return `${cfg.host}:${cfg.port}`;
}
