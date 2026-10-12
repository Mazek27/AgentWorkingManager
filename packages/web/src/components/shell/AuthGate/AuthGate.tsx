import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '@/api/client';
import { AUTHORIZED_EVENT, UNAUTHORIZED_EVENT, hashWithoutToken, tokenFromHash } from '@/lib/agents/auth';
import { TokenForm } from './TokenForm';
import { login } from './login';

/**
 * Shows the token form instead of the app while the server answers 401 (`awm:unauthorized` from `apiFetch`).
 * A `#token=<t>` link logs in on load and is scrubbed from the address bar; the app renders only once that login
 * settled, so no query runs without the new cookie (an early 401 would show the token form, an early anonymous
 * `/api/auth/me` would hide the signed-in user). After a login every query is refetched and the SSE stream
 * reconnects (`awm:authorized`).
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [needsToken, setNeedsToken] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const linkHandled = useRef(false);
  const [linkPending, setLinkPending] = useState(() => typeof window !== 'undefined' && tokenFromHash(window.location.hash) !== null);

  useEffect(() => {
    const onUnauthorized = () => setNeedsToken(true);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const authorized = () => {
    setNeedsToken(false);
    setLinkError(null);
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
      .then(authorized, (err: unknown) => {
        if (err instanceof ApiError && err.status === 404) return; // auth is off on this server: nothing to do
        setNeedsToken(true);
        setLinkError(err instanceof ApiError && err.status === 401 ? 'The token in the link is wrong.' : 'Login with the link failed.');
      })
      .finally(() => setLinkPending(false));
  }, []); // once on load

  if (linkPending) return null;
  if (needsToken) return <TokenForm initialError={linkError} onAuthorized={authorized} />;
  return <>{children}</>;
}
