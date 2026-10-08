import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, apiFetch, jsonBody } from '../api/client';
import { AUTHORIZED_EVENT, UNAUTHORIZED_EVENT, hashWithoutToken, tokenFromHash } from '../lib/auth';
import { btnPrimary, card, input, label, mutedText } from '../lib/ui';

/** `POST /api/auth`: sets the HttpOnly cookie; the token itself is never stored in the page. */
async function login(token: string): Promise<void> {
  await apiFetch<void>('/api/auth', { method: 'POST', ...jsonBody({ token }) });
}

function TokenGate({ initialError, onAuthorized }: { initialError: string | null; onAuthorized: () => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(initialError);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(value);
      setToken('');
      onAuthorized();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'Wrong token.' : err instanceof Error ? err.message : 'Login failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 text-slate-900 dark:bg-zinc-950 dark:text-zinc-100">
      <form onSubmit={submit} className={`${card} w-full max-w-sm p-6`}>
        <h1 className="text-base font-semibold">This AWM server requires a token</h1>
        <p className={`mt-1 text-sm ${mutedText}`}>
          Paste the API token (on the server machine: <code>~/.awm/token</code>, or the <code>#token=</code> link printed by{' '}
          <code>awm serve</code>).
        </p>
        <label htmlFor="awm-token" className={`${label} mt-4`}>
          Token
        </label>
        <input
          id="awm-token"
          type="password"
          autoComplete="current-password"
          autoFocus
          className={input}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        {error && (
          <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        <button type="submit" className={`${btnPrimary} mt-4 w-full`} disabled={busy || token.trim() === ''}>
          {busy ? 'Checking...' : 'Unlock'}
        </button>
      </form>
    </div>
  );
}

/**
 * Shows the TokenGate instead of the app while the server answers 401 (`awm:unauthorized` from `apiFetch`).
 * A `#token=<t>` link logs in on load and is scrubbed from the address bar. After a login every query is
 * refetched and the SSE stream reconnects (`awm:authorized`).
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [needsToken, setNeedsToken] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const linkHandled = useRef(false);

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
    login(token).then(authorized, (err: unknown) => {
      if (err instanceof ApiError && err.status === 404) return; // auth is off on this server: nothing to do
      setNeedsToken(true);
      setLinkError(err instanceof ApiError && err.status === 401 ? 'The token in the link is wrong.' : 'Login with the link failed.');
    });
  }, []); // once on load

  if (needsToken) return <TokenGate initialError={linkError} onAuthorized={authorized} />;
  return <>{children}</>;
}
