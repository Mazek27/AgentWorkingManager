import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import { renderStatic } from '@/test/renderStatic';
import { AuthGateView } from './AuthGate';
import { FAILED_LINK_NOTICE, resolveLinkFailure, STALE_LINK_NOTICE } from './login';

const ok = () => Promise.resolve({ user: null, authRequired: false, canManageUsers: true, canInvite: false });
const unauthorized = () => Promise.reject(new ApiError(401, 'Unauthorized'));
const noop = () => {};

const view = (state: {
  linkPending?: boolean;
  needsToken?: boolean;
  linkError?: string | null;
  notice?: string | null;
}) =>
  renderStatic(
    <AuthGateView
      linkPending={state.linkPending ?? false}
      needsToken={state.needsToken ?? false}
      linkError={state.linkError ?? null}
      notice={state.notice ?? null}
      onAuthorized={noop}
      onDismissNotice={noop}
    >
      <p>the app</p>
    </AuthGateView>,
  );

describe('resolveLinkFailure', () => {
  it('ignores a 404 (auth is off on this server) without probing', async () => {
    let probed = false;
    const probe = () => {
      probed = true;
      return ok();
    };
    expect(await resolveLinkFailure(new ApiError(404, 'off'), probe)).toEqual({ kind: 'ignore' });
    expect(probed).toBe(false);
  });

  it('a stale link (401) on a board without a token opens it anonymously with a notice', async () => {
    expect(await resolveLinkFailure(new ApiError(401, 'Invalid token'), ok)).toEqual({
      kind: 'anonymous',
      notice: STALE_LINK_NOTICE,
    });
  });

  it('a 401 on a board that requires a token shows the gate', async () => {
    expect(await resolveLinkFailure(new ApiError(401, 'Invalid token'), unauthorized)).toEqual({
      kind: 'gate',
      error: 'The token in the link is wrong.',
    });
  });

  it('another failure: anonymous when the board answers, gate when it does not', async () => {
    expect(await resolveLinkFailure(new ApiError(500, 'boom'), ok)).toEqual({
      kind: 'anonymous',
      notice: FAILED_LINK_NOTICE,
    });
    expect(
      await resolveLinkFailure(new ApiError(0, 'Network error'), () => Promise.reject(new ApiError(0, 'x'))),
    ).toEqual({
      kind: 'gate',
      error: 'Login with the link failed.',
    });
  });
});

describe('AuthGateView', () => {
  it('renders nothing while the link login is pending', () => {
    expect(view({ linkPending: true })).toBe('');
  });

  it('shows the token form with the link error when a token is needed', () => {
    const html = view({ needsToken: true, linkError: 'The token in the link is wrong.' });
    expect(html).toContain('This AWM server requires a token');
    expect(html).toContain('The token in the link is wrong.');
    expect(html).not.toContain('the app');
  });

  it('shows the app with a dismissible notice after a stale link on a board without a token', () => {
    const html = view({ notice: STALE_LINK_NOTICE });
    expect(html).toContain('the app');
    expect(html).toContain('role="alert"');
    expect(html).toContain('This login link is no longer valid; ask an admin for a new one.');
    expect(html).toContain('aria-label="Dismiss"');
    expect(html).not.toContain('This AWM server requires a token');
  });

  it('shows only the app without a notice', () => {
    const html = view({});
    expect(html).toBe('<p>the app</p>');
  });
});
