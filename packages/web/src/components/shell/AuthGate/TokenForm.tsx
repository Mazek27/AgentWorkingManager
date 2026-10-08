import { useState, type FormEvent } from 'react';
import { ApiError } from '@/api/client';
import { btnPrimary, card, input, label, mutedText } from '@/lib/ui';
import { login } from './login';

export function TokenForm({ initialError, onAuthorized }: { initialError: string | null; onAuthorized: () => void }) {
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
    <div className="flex min-h-screen items-center justify-center bg-bg px-4 text-fg">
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
          <p role="alert" className="mt-2 text-sm text-red-text">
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
