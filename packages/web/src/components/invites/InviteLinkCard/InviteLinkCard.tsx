import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';

/**
 * The one-time invite link (after Create / Resend): the board shows it only now, the server keeps just the token's
 * hash. Whoever opens the link picks a name and becomes a user.
 */
export function InviteLinkCard({
  url,
  emailed,
  emailError,
  email,
  onDismiss,
}: {
  url: string;
  /** The link was also sent by e-mail to `email`. */
  emailed: boolean;
  /** Queuing the mail failed (the invite exists). */
  emailError?: string;
  email?: string | null;
  onDismiss: () => void;
}) {
  const { copied, copy } = useCopyFeedback();
  return (
    <Card as="section" aria-label="Invite link" className="flex flex-col gap-2 border-accent p-4">
      <h2 className="text-sm font-semibold">Invite link</h2>
      <p className="text-[13px] text-muted">
        {emailed && email ? `Sent to ${email}. ` : ''}
        {emailError ? `E-mail failed: ${emailError}. ` : ''}Send it privately. It works once and expires in 7 days; it
        is shown only now (Resend makes a new one).
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          readOnly
          value={url}
          aria-label="Invite URL"
          className="min-w-0 flex-1 font-mono text-xs"
          onFocus={(e) => e.currentTarget.select()}
        />
        <Button size="sm" onClick={() => copy(url)}>
          Copy
        </Button>
        <Button size="sm" variant="link" onClick={onDismiss}>
          Done
        </Button>
        <span aria-live="polite" className="text-xs text-muted">
          {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : ''}
        </span>
      </div>
    </Card>
  );
}
