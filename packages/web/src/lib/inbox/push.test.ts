import { describe, expect, it } from 'vitest';
import { DEFAULT_PREFS } from './notify';
import { pushKinds, pushSupport, sameKey, urlBase64ToUint8Array, wantsPush } from './push';

const config = { enabled: true, publicKey: 'BAAB' };
const env = { hasServiceWorker: true, hasPushManager: true, registered: true, config };

describe('pushSupport', () => {
  it('needs the APIs, the worker and a server with push on', () => {
    expect(pushSupport({ ...env, hasPushManager: false })).toBe('unsupported');
    expect(pushSupport({ ...env, hasServiceWorker: false })).toBe('unsupported');
    expect(pushSupport({ ...env, registered: false })).toBe('noWorker');
    expect(pushSupport({ ...env, config: { enabled: false, publicKey: null } })).toBe('off');
    expect(pushSupport({ ...env, config: undefined })).toBe('off');
    expect(pushSupport(env)).toBe('ready');
  });
});

describe('wantsPush', () => {
  const on = { ...DEFAULT_PREFS, enabled: true, push: true };
  it('only with notifications on, push on, permission granted, push ready and at least one kind', () => {
    expect(wantsPush(on, 'granted', 'ready')).toBe(true);
    expect(wantsPush({ ...on, enabled: false }, 'granted', 'ready')).toBe(false);
    expect(wantsPush({ ...on, push: false }, 'granted', 'ready')).toBe(false);
    expect(wantsPush(on, 'default', 'ready')).toBe(false);
    expect(wantsPush(on, 'granted', 'off')).toBe(false);
    const none = Object.fromEntries(Object.keys(on.kinds).map((k) => [k, false])) as typeof on.kinds;
    expect(wantsPush({ ...on, kinds: none }, 'granted', 'ready')).toBe(false);
  });

  it('sends the checked kinds in NOTIFY_KINDS order', () => {
    expect(pushKinds(DEFAULT_PREFS)).toEqual(['needsInput', 'blocked', 'done', 'inReview', 'agentRegistered']);
  });
});

describe('VAPID keys', () => {
  it('decodes base64url without padding', () => {
    expect([...urlBase64ToUint8Array('-_8')]).toEqual([0xfb, 0xff]);
    expect([...urlBase64ToUint8Array('AQID')]).toEqual([1, 2, 3]);
  });

  it('compares a subscription key with the server key', () => {
    const key = new Uint8Array([1, 2, 3]).buffer;
    expect(sameKey(key, 'AQID')).toBe(true);
    expect(sameKey(key, 'AQIE')).toBe(false);
    expect(sameKey(null, 'AQID')).toBe(false);
  });
});
