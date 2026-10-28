import { DeviceNameSchema } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { MutationError } from '@/components/common/MutationError';
import { Brand } from '@/components/shell/Brand';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';

export type ConnectPhase = 'form' | 'waiting' | 'rejected' | 'revoked' | 'connected' | 'invalid-rd';

/** Presentational card of the public device connect page (a phone-width column). */
export function DeviceConnectView({
  phase,
  name,
  error,
  pending = false,
  onSubmit,
  onRetry,
}: {
  phase: ConnectPhase;
  /** Name the request was made with (waiting / decided states). */
  name?: string | undefined;
  /** Create-request error (409 already registered, 429 too many requests, 400 invalid name). */
  error?: unknown;
  pending?: boolean;
  onSubmit: (name: string) => void;
  /** Back to the form after a rejected / revoked request. */
  onRetry?: () => void;
}) {
  const [value, setValue] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const parsed = DeviceNameSchema.safeParse(value);
    if (!parsed.success) {
      setNameError(parsed.error.issues[0]?.message ?? 'Invalid name');
      return;
    }
    setNameError(null);
    onSubmit(parsed.data);
  };

  let body;
  if (phase === 'invalid-rd') {
    body = (
      <p role="alert" className="text-[13px] font-medium text-red-text">
        This link is not valid: the address to return to is missing or malformed. Open the service again.
      </p>
    );
  } else if (phase === 'connected') {
    body = (
      <>
        <h1 className="text-xl font-bold">Device connected</h1>
        <p className="text-sm text-fg-body">This device is approved. Open the service you wanted to reach.</p>
      </>
    );
  } else if (phase === 'waiting') {
    body = (
      <>
        <h1 className="text-xl font-bold">Waiting for approval</h1>
        <p role="status" aria-live="polite" className="text-sm text-fg-body">
          {name ? `"${name}" asked` : 'Your request was sent'} for access. An admin has to approve it on the board; this
          page continues by itself.
        </p>
      </>
    );
  } else if (phase === 'rejected' || phase === 'revoked') {
    body = (
      <>
        <h1 className="text-xl font-bold">{phase === 'rejected' ? 'Request rejected' : 'Access revoked'}</h1>
        <p role="alert" className="text-sm text-fg-body">
          {phase === 'rejected' ? 'An admin rejected this device.' : 'An admin revoked this device.'} You can ask again.
        </p>
        {onRetry && (
          <Button variant="primary" size="lg" className="w-full" onClick={onRetry}>
            Ask again
          </Button>
        )}
      </>
    );
  } else {
    body = (
      <>
        <h1 className="text-xl font-bold">Connect this device</h1>
        <p className="text-sm text-fg-body">
          Name this device (for example "Anna's phone"). An admin approves it once; after that it opens the services
          without asking again.
        </p>
        <form onSubmit={submit} aria-label="Connect device" className="flex flex-col gap-3">
          <Input
            aria-label="Device name"
            placeholder="Device name"
            maxLength={60}
            autoFocus
            className="w-full"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          {nameError && (
            <p role="alert" className="text-sm text-red-text">
              {nameError}
            </p>
          )}
          <Button
            type="submit"
            variant="primary"
            size="lg"
            className="w-full"
            disabled={pending || value.trim() === ''}
          >
            {pending ? 'Sending…' : 'Request access'}
          </Button>
          <MutationError error={error} conflict="This device is already registered." />
        </form>
      </>
    );
  }

  return (
    <Card as="section" aria-label="Device connect" className="flex w-full max-w-[440px] flex-col gap-3.5 p-5">
      <Brand />
      {body}
    </Card>
  );
}
