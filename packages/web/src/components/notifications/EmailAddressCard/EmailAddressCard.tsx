import type { FormEvent } from 'react';
import { useState } from 'react';
import { useMe, useSendTestMail, useServerFeatures, useSetMyEmail } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

/**
 * "Email" card of `/settings/notifications` (CONTRACT "Email"): the signed-in user's own address (Save / clear) and a
 * "Send test mail" button. Without SMTP on the server (`features.email`) only a muted line is shown.
 */
export function EmailAddressCard() {
  const features = useServerFeatures();
  const me = useMe();
  const saved = me.data?.user?.email ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;
  const save = useSetMyEmail();
  const test = useSendTestMail();
  const dirty = value.trim().toLowerCase() !== saved;

  if (!features.email) {
    return (
      <SectionCard id="email" title="Email">
        <p className="text-sm text-muted">Email is not configured on this server</p>
      </SectionCard>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || save.isPending) return;
    const email = value.trim();
    save.mutate({ email: email === '' ? null : email }, { onSuccess: () => setDraft(null) });
  };

  return (
    <SectionCard
      id="email"
      title="Email"
      intro="Your address for the email channel below and for the project digest. Only you and admins see it."
    >
      <form onSubmit={submit} className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          type="email"
          inputMode="email"
          autoComplete="email"
          placeholder="you@example.com"
          aria-label="Your email address"
          value={value}
          disabled={save.isPending}
          onChange={(e) => {
            setDraft(e.target.value);
            save.reset();
          }}
          className="sm:max-w-sm"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={!dirty || save.isPending}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
          <Button type="button" disabled={!saved || dirty || test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? 'Sending…' : 'Send test mail'}
          </Button>
        </div>
      </form>
      <MutationError error={save.error} />
      <MutationError error={test.error} />
      {save.isSuccess && !dirty && <span className="text-xs text-muted">Saved.</span>}
      {test.isSuccess && <span className="text-xs text-muted">Test mail queued</span>}
    </SectionCard>
  );
}
