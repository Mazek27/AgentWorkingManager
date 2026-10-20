import { useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { AUTHORIZED_EVENT, hashWithoutToken, tokenFromHash, UNAUTHORIZED_EVENT } from '@/lib/agents/auth';
import { LinkNotice } from './LinkNotice';
import { fetchMe, login, resolveLinkFailure } from './login';
import { TokenForm } from './TokenForm';

/**
 * Shows the token form instead of the app while the server answers 401 (`awm:unauthorized` from `apiFetch`).
 * A `#token=<t>` link logs in on load and is scrubbed from the address bar; the app renders only once that login
 * settled, so no query runs without the new cookie (an early 401 would show the token form, an early anonymous
 * `/api/auth/me` would hide the signed-in user). After a login every query is refetched and the WebSocket
 * reconnects (`awm:authorized`). A failed link login shows the token form only when the server refuses anonymous
 * requests; on a board without a token (a stale / rotated user link) the app opens anonymously with a notice.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [needsToken, setNeedsToken] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const linkHandled = useRef(false);
  const [linkPending, setLinkPending] = useState(
    () => typeof window !== 'undefined' && tokenFromHash(window.location.hash) !== null,
  );

  useEffect(() => {
    const onUnauthorized = () => setNeedsToken(true);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const authorized = () => {
    setNeedsToken(false);
    setLinkError(null);
    setNotice(null);
    window.dispatchEvent(new Event(AUTHORIZED_EVENT));
    void qc.invalidateQueries();
  };

  useEffect(() => {
    if (linkHandled.current) return;
    linkHandled.current = true;
    const token = tokenFromHash(window.location.hash);
    if (!token) return;
    const { pathname, search, hash } = window.location;
    window.history.replaceState(window.history.state, '', `${pathname}${search}${hashWithoutToken(hash)}`);
    login(token)
      .then(authorized, async (err: unknown) => {
        const outcome = await resolveLinkFailure(err, fetchMe);
        if (outcome.kind === 'anonymous') {
          // The 401 of the link's own `POST /api/auth` raised `awm:unauthorized`; the board itself does not need a token.
          setNeedsToken(false);
          setNotice(outcome.notice);
        }
        if (outcome.kind === 'gate') {
          setNeedsToken(true);
          setLinkError(outcome.error);
        }
      })
      .finally(() => setLinkPending(false));
  }, []); // once on load

  return (
    <AuthGateView
      linkPending={linkPending}
      needsToken={needsToken}
      linkError={linkError}
      notice={notice}
      onAuthorized={authorized}
      onDismissNotice={() => setNotice(null)}
    >
      {children}
    </AuthGateView>
  );
}

/** What AuthGate renders for a given state (exported for tests). */
export function AuthGateView({
  linkPending,
  needsToken,
  linkError,
  notice,
  onAuthorized,
  onDismissNotice,
  children,
}: {
  linkPending: boolean;
  needsToken: boolean;
  linkError: string | null;
  notice: string | null;
  onAuthorized: () => void;
  onDismissNotice: () => void;
  children: ReactNode;
}) {
  if (linkPending) return null;
  if (needsToken) return <TokenForm initialError={linkError} onAuthorized={onAuthorized} />;
  return (
    <>
      {notice && <LinkNotice message={notice} onDismiss={onDismissNotice} />}
      {children}
    </>
  );
}
