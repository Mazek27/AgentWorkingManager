import { describe, expect, it } from 'vitest';
import { parseMailConfig, redactedSummary } from './config.js';
import { isPermanentMailError } from './transport.js';

describe('parseMailConfig', () => {
  it('is null when unset or empty', () => {
    expect(parseMailConfig({})).toBeNull();
    expect(parseMailConfig({ AWM_SMTP_URL: '  ' })).toBeNull();
  });
  it('defaults ports and from', () => {
    expect(parseMailConfig({ AWM_SMTP_URL: 'smtp://mail.example.com' })).toEqual({
      host: 'mail.example.com',
      port: 587,
      secure: false,
      user: null,
      pass: null,
      from: 'AWM <awm@localhost>',
    });
    const s = parseMailConfig({ AWM_SMTP_URL: 'smtps://mail.example.com', AWM_MAIL_FROM: 'Board <b@x.io>' })!;
    expect(s).toMatchObject({ port: 465, secure: true, from: 'Board <b@x.io>' });
  });
  it('takes an explicit port and decodes credentials', () => {
    const c = parseMailConfig({ AWM_SMTP_URL: 'smtp://us%40er:p%3Ass%2Fw@h.io:2525' })!;
    expect(c).toMatchObject({ host: 'h.io', port: 2525, user: 'us@er', pass: 'p:ss/w' });
    expect(redactedSummary(c)).toBe('h.io:2525');
  });
  it('rejects bad values without echoing the password', () => {
    for (const url of [
      'http://u:secretpw@h.io',
      'smtp://u:secretpw@h.io:99999',
      'not a url secretpw',
      'smtp://u:%E0%A4%A@h.io',
    ]) {
      let msg = '';
      try {
        parseMailConfig({ AWM_SMTP_URL: url });
      } catch (err) {
        msg = (err as Error).message;
      }
      expect(msg).toContain('AWM_SMTP_URL');
      expect(msg).not.toContain('secretpw');
    }
  });
  it('rejects a multi-line from', () => {
    expect(() => parseMailConfig({ AWM_SMTP_URL: 'smtp://h.io', AWM_MAIL_FROM: 'a\r\nBcc: x' })).toThrow(
      'AWM_MAIL_FROM',
    );
  });
});

describe('isPermanentMailError', () => {
  it('flags 5xx only', () => {
    expect(isPermanentMailError({ responseCode: 550 })).toBe(true);
    expect(isPermanentMailError({ responseCode: 451 })).toBe(false);
    expect(isPermanentMailError(new Error('ECONNRESET'))).toBe(false);
    expect(isPermanentMailError(null)).toBe(false);
  });
});
