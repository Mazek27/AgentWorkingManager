import nodemailer from 'nodemailer';
import type { MailConfig } from './config.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailTransport {
  send(msg: MailMessage): Promise<{ messageId: string }>;
  verify(): Promise<void>;
}

const TIMEOUT_MS = 15000;

export function createMailTransport(cfg: MailConfig): MailTransport {
  const t = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user !== null ? { user: cfg.user, pass: cfg.pass ?? '' } : undefined,
    connectionTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
  });
  return {
    async send(msg) {
      const info = await t.sendMail({
        from: cfg.from,
        to: msg.to,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
      });
      return { messageId: String(info.messageId ?? '') };
    },
    async verify() {
      await t.verify();
    },
  };
}

/** An SMTP 5xx reply (bad recipient, policy): retrying does not help. */
export function isPermanentMailError(err: unknown): boolean {
  const code = (err as { responseCode?: unknown } | null)?.responseCode;
  return typeof code === 'number' && code >= 500 && code < 600;
}
