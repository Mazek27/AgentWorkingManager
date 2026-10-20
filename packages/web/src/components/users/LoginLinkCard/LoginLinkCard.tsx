import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';

/**
 * The one-time login link of a user (after Add user / New login link): the board shows it only now, the server keeps
 * just the token's hash. Opening the link signs the browser in as that user.
 */
export function LoginLinkCard({ name, url, onDismiss }: { name: string; url: string; onDismiss: () => void }) {
  const { copied, copy } = useCopyFeedback();
  return (
    <Card as="section" aria-label={`Login link for ${name}`} className="flex flex-col gap-2 border-accent p-4">
      <h2 className="text-sm font-semibold">Login link for {name}</h2>
      <p className="text-[13px] text-muted">
        Send it to {name} privately. It is shown only once; a new link replaces it and signs out the old sessions.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          readOnly
          value={url}
          aria-label="Login link"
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
