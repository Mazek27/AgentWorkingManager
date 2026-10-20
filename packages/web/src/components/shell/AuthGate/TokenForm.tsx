import { type FormEvent, useState } from 'react';
import { ApiError } from '@/api/client';
import { FormField } from '@/components/common/FormField';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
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
      setError(
        err instanceof ApiError && err.status === 401
          ? 'Wrong token.'
          : err instanceof Error
            ? err.message
            : 'Login failed.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg px-4 text-fg">
      <Card as="form" onSubmit={submit} className="w-full max-w-sm p-6">
        <h1 className="text-base font-semibold">This AWM server requires a token</h1>
        <p className="mt-1 text-sm text-muted">
          Open the login link you were given, or paste its token here (the server's own token is in{' '}
          <code>~/.awm/token</code> on the server machine; <code>awm serve</code> prints a <code>#token=</code> link).
        </p>
        <FormField id="awm-token" label="Token" className="mt-4">
          <Input
            id="awm-token"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </FormField>
        {error && (
          <p role="alert" className="mt-2 text-sm text-red-text">
            {error}
          </p>
        )}
        <Button type="submit" variant="primary" className="mt-4 w-full" disabled={busy || token.trim() === ''}>
          {busy ? 'Checking...' : 'Unlock'}
        </Button>
      </Card>
    </div>
  );
}
