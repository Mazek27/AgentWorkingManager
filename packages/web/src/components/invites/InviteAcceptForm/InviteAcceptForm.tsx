import { useState, type FormEvent } from 'react';
import { USER_NAME_MAX, UserNameSchema, type InvitePreview } from '@awm/shared';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { ROLE_HINTS, ROLE_LABELS } from '@/lib/agents/users';

const DEAD: Record<Exclude<InvitePreview['status'], 'pending'>, string> = {
  expired: 'This invite has expired.',
  accepted: 'This invite was already used.',
  revoked: 'This invite was revoked.',
};

export interface InviteAcceptViewProps {
  preview: InvitePreview;
  /** Accept error (409 expired / used / revoked / name taken, 400 invalid name). */
  error?: unknown;
  pending?: boolean;
  /** Set after a successful accept: shows the personal login link instead of the form. */
  loginUrl?: string;
  /** Opens the board (default: full load of `/`). */
  onOpenBoard?: () => void;
  onAccept: (name: string) => void;
}

/** Presentational invite card: who invited, role, projects, a name field and Join; dead statuses show a message only. */
export function InviteAcceptView({ preview, error, pending = false, loginUrl, onOpenBoard, onAccept }: InviteAcceptViewProps) {
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const { copied, copy } = useCopyFeedback();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const value = name.trim();
    if (!value || pending) return;
    const parsed = UserNameSchema.safeParse(value);
    if (!parsed.success) {
      setNameError(parsed.error.issues[0]?.message ?? 'Invalid name');
      return;
    }
    setNameError(null);
    onAccept(parsed.data);
  };

  if (loginUrl) {
    return (
      <Card as="section" aria-label="Invite accepted" className="flex w-full max-w-md flex-col gap-3 p-6">
        <h1 className="text-lg font-semibold">Welcome to AWM</h1>
        <p className="text-[13px] text-muted">
          Save this link: it signs you in again on another browser or after the cookie expires (30 days). Shown only now.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Input readOnly value={loginUrl} aria-label="Login link" className="min-w-0 flex-1 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
          <Button size="sm" onClick={() => copy(loginUrl)}>
            Copy
          </Button>
          <span aria-live="polite" className="text-xs text-muted">
            {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : ''}
          </span>
        </div>
        <Button variant="primary" onClick={onOpenBoard ?? (() => window.location.assign('/'))}>
          Open the board
        </Button>
      </Card>
    );
  }

  return (
    <Card className="flex w-full max-w-md flex-col gap-4 p-6">
      <h1 className="text-lg font-semibold">You are invited to AWM</h1>
      {preview.status !== 'pending' ? (
        <p role="alert" className="text-sm text-red-text">
          {DEAD[preview.status]} Ask {preview.invitedBy ?? 'whoever sent it'} for a new link.
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt>Invited by</dt>
            <dd>{preview.invitedBy ?? 'the board owner'}</dd>
            <dt>Role</dt>
            <dd>
              {ROLE_LABELS[preview.role]} ({ROLE_HINTS[preview.role]})
            </dd>
            {preview.projects.length > 0 && (
              <>
                <dt>Projects</dt>
                <dd>{preview.projects.map((p) => p.name).join(', ')}</dd>
              </>
            )}
            <dt>Expires</dt>
            <dd>
              <RelativeTime iso={preview.expiresAt} now={Date.now()} />
            </dd>
          </dl>
          <form onSubmit={submit} aria-label="Accept invite" className="flex flex-col gap-3">
            <Input
              aria-label="Your name"
              placeholder="Your name"
              maxLength={USER_NAME_MAX}
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <p className="text-xs text-muted">1 to {USER_NAME_MAX} characters, unique on the board.</p>
            {nameError && (
              <p role="alert" className="text-sm text-red-text">
                {nameError}
              </p>
            )}
            <Button type="submit" variant="primary" disabled={pending || name.trim() === ''}>
              {pending ? 'Joining…' : 'Join'}
            </Button>
            <MutationError error={error} conflict="This name is taken or the invite is no longer valid." />
          </form>
        </>
      )}
    </Card>
  );
}
