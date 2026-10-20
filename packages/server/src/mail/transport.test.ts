import { describe, expect, it } from 'vitest';
import { createMailTransport } from './transport.js';

describe('createMailTransport', () => {
  it('builds a transport without touching the network', () => {
    const t = createMailTransport({
      host: '127.0.0.1',
      port: 2525,
      secure: false,
      user: null,
      pass: null,
      from: 'AWM <awm@localhost>',
    });
    expect(typeof t.send).toBe('function');
    expect(typeof t.verify).toBe('function');
  });
});
