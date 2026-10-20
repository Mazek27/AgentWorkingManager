import {
  AWM_WS_PROTOCOL,
  WS_CLOSE_SERVICE_RESTART,
  WS_CLOSE_UNAUTHORIZED,
  WsClientMessageSchema,
  WsServerMessageSchema,
} from '@awm/shared';
import { describe, expect, it } from 'vitest';

describe('WebSocket message schemas', () => {
  it('exposes the subprotocol and close codes', () => {
    expect(AWM_WS_PROTOCOL).toBe('awm.v1');
    expect(WS_CLOSE_SERVICE_RESTART).toBe(1012);
    expect(WS_CLOSE_UNAUTHORIZED).toBe(4401);
  });

  it('round-trips client messages', () => {
    for (const m of [
      { type: 'subscribe', projects: '*', hints: true },
      { type: 'subscribe', projects: ['p1', 'p2'], hints: false },
      { type: 'ping' },
      { type: 'resume', instanceId: 'abc', seq: 42 },
    ]) {
      expect(WsClientMessageSchema.parse(JSON.parse(JSON.stringify(m)))).toEqual(m);
    }
  });

  it('rejects malformed client messages', () => {
    expect(WsClientMessageSchema.safeParse({ type: 'nope' }).success).toBe(false);
    expect(WsClientMessageSchema.safeParse({ type: 'subscribe', projects: 'p1', hints: true }).success).toBe(false);
    expect(WsClientMessageSchema.safeParse({ type: 'subscribe', projects: [] }).success).toBe(false);
    expect(WsClientMessageSchema.safeParse({ type: 'resume', instanceId: 'a', seq: -1 }).success).toBe(false);
  });

  it('round-trips server messages', () => {
    for (const m of [
      { type: 'hello', v: 1, instanceId: 'i1', seq: 0, serverVersion: '1.2.3' },
      { type: 'event', seq: 7, event: { type: 'task.changed', projectId: 'p1', taskId: 't1' } },
      { type: 'resync', reason: 'unknown-instance' },
      { type: 'pong' },
      { type: 'error', code: 'bad_message', message: 'nope' },
    ]) {
      expect(WsServerMessageSchema.parse(JSON.parse(JSON.stringify(m)))).toEqual(m);
    }
  });

  it('validates the embedded ServerEvent', () => {
    expect(
      WsServerMessageSchema.safeParse({ type: 'event', seq: 1, event: { type: 'bogus', projectId: 'p' } }).success,
    ).toBe(false);
  });
});
