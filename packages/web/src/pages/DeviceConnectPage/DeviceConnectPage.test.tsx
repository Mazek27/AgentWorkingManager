import type { DeviceRequestState } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { connectTarget, DeviceConnectPage, validRd } from './DeviceConnectPage';

const render = (state: DeviceRequestState | null, route = '/devices/connect?rd=https%3A%2F%2Fkamery.home%2F') =>
  renderStatic(<DeviceConnectPage />, {
    route,
    path: '/devices/connect',
    data: state ? [[keys.deviceRequest(), state]] : [],
  });

describe('DeviceConnectPage', () => {
  it('no request yet: the name form', () => {
    const html = render({ status: 'none' });
    expect(html).toContain('aria-label="Connect device"');
    expect(html).toContain('Request access');
  });

  it('a pending request on load goes straight to the waiting state', () => {
    const html = render({ status: 'pending', deviceId: 'd1', name: 'Anna phone' });
    expect(html).toContain('Waiting for approval');
    expect(html).toContain('Anna phone');
    expect(html).not.toContain('aria-label="Connect device"');
  });

  it('rejected and revoked show a message with a way to ask again', () => {
    expect(render({ status: 'rejected', deviceId: 'd1', name: 'x' })).toContain('Request rejected');
    const revoked = render({ status: 'revoked', deviceId: 'd1', name: 'x' });
    expect(revoked).toContain('Access revoked');
    expect(revoked).toContain('Ask again');
  });

  it('approved without rd ends on the connected page', () => {
    expect(render({ status: 'approved', connected: true }, '/devices/connect')).toContain('Device connected');
  });

  it('an invalid rd shows an error instead of the form', () => {
    const html = render({ status: 'none' }, '/devices/connect?rd=javascript%3Aalert(1)');
    expect(html).toContain('This link is not valid');
    expect(html).not.toContain('Request access');
  });

  it('validates rd and builds the reload target', () => {
    expect(validRd('https://kamery.home/a?b=1')).toBe(true);
    expect(validRd('/relative')).toBe(false);
    expect(validRd('https://u:p@kamery.home/')).toBe(false);
    expect(validRd(null)).toBe(false);
    expect(connectTarget('https://kamery.home/a?b=1')).toBe(
      '/devices/connect?rd=https%3A%2F%2Fkamery.home%2Fa%3Fb%3D1',
    );
  });
});
