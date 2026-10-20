import type { ProjectDigestSettings } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { useClearDigestSettings, useSendDigest, useSetDigestSettings, useWebhooks } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { NextRunsPreview } from '@/components/settings/ScheduleForm/NextRunsPreview';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { useTick } from '@/hooks/useTick';
import {
  canSubmitDigest,
  type DigestFormState,
  digestFormFrom,
  digestWebhookHint,
  digestWebhookLabel,
  emptyDigestForm,
  isDigestFormDirty,
  toSetDigestInput,
} from '@/lib/activity/digest';
import { browserTimeZone, formatRunTime, previewRuns } from '@/lib/projects/schedules';

const CRON_HINT =
  'minute hour day-of-month month day-of-week, e.g. 0 9 * * 1 = Mondays 09:00; also @daily, @weekly, @monthly.';

/**
 * Schedule form of the digest: cron, time zone and the webhook that receives it. Save creates / changes the schedule,
 * "Turn off" removes it, "Send now" queues a digest of the last 7 days to the picked webhook. A first digest covers
 * the time since the schedule was saved.
 */
export function DigestForm({ projectId, settings }: { projectId: string; settings: ProjectDigestSettings | null }) {
  const webhooks = useWebhooks(projectId);
  const save = useSetDigestSettings(projectId);
  const clear = useClearDigestSettings(projectId);
  const send = useSendDigest(projectId);
  const now = useTick(30_000);
  const [f, setState] = useState<DigestFormState>(() =>
    settings ? digestFormFrom(settings) : emptyDigestForm(browserTimeZone()),
  );
  const set = (patch: Partial<DigestFormState>) => {
    send.reset();
    setState((prev) => ({ ...prev, ...patch }));
  };
  const preview = previewRuns(f.cron, f.timezone, new Date());
  const hooks = webhooks.data ?? [];
  const hint = digestWebhookHint(f.webhookId, hooks, webhooks.isSuccess);
  // A picked webhook deleted meanwhile (another tab, the Webhooks section) can be neither saved nor sent to.
  const gone = webhooks.isSuccess && f.webhookId !== '' && !hooks.some((w) => w.id === f.webhookId);
  const options = hooks.map((w) => ({ value: w.id, label: digestWebhookLabel(w) }));
  const dirty = isDigestFormDirty(f, settings);
  const pending = save.isPending || clear.isPending;
  const canSubmit = canSubmitDigest(f, preview) && !gone;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (canSubmit && dirty) save.mutate(toSetDigestInput(f));
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Digest schedule">
      {hooks.length === 0 && !webhooks.isPending ? (
        <p className="text-sm text-muted">
          A scheduled digest needs a webhook.{' '}
          <Link className="text-accent-text hover:underline" to={{ hash: '#webhooks' }}>
            Add one in Webhooks
          </Link>
          .
        </p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-[1fr_1fr]">
            <FormField id="dg-cron" label="Cron" hint={CRON_HINT} error={preview.error ?? undefined}>
              <Input
                id="dg-cron"
                className="font-mono"
                value={f.cron}
                onChange={(e) => set({ cron: e.target.value })}
                maxLength={200}
                required
                aria-invalid={preview.error ? true : undefined}
                aria-describedby={preview.error ? 'dg-cron-error' : undefined}
              />
            </FormField>
            <FormField id="dg-tz" label="Time zone" hint="IANA name, e.g. UTC or Europe/Warsaw.">
              <Input
                id="dg-tz"
                value={f.timezone}
                onChange={(e) => set({ timezone: e.target.value })}
                maxLength={64}
                required
              />
            </FormField>
          </div>
          <FormField
            id="dg-webhook"
            label="Send to webhook"
            hint={hint.warn ? <span className="text-amber-text">{hint.text}</span> : hint.text}
          >
            <Select
              id="dg-webhook"
              value={f.webhookId}
              onValueChange={(webhookId) => set({ webhookId })}
              options={options}
              placeholder="Pick a webhook"
            />
          </FormField>
          <NextRunsPreview runs={preview.runs} timeZone={f.timezone} enabled />
          {settings && (
            <p className="text-xs text-muted">
              Last window ended <RelativeTime iso={settings.lastRunAt} now={now} />
              {settings.nextRunAt && (
                <>
                  {' · next digest '}
                  <time dateTime={settings.nextRunAt} className="font-mono">
                    {formatRunTime(settings.nextRunAt, settings.timezone)}
                  </time>
                </>
              )}
              {' · to '}
              {settings.webhookName}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {send.isSuccess && (
              <span className="mr-auto text-xs text-muted">
                Queued; its status is in the webhook&apos;s delivery log.
              </span>
            )}
            {settings && (
              <Button type="button" disabled={pending} onClick={() => clear.mutate()}>
                Turn off
              </Button>
            )}
            <Button
              type="button"
              disabled={f.webhookId === '' || gone || send.isPending}
              onClick={() => send.mutate({ webhookId: f.webhookId })}
            >
              {send.isPending ? 'Sending...' : 'Send now'}
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit || !dirty || pending}>
              {settings ? 'Save' : 'Turn on'}
            </Button>
          </div>
          <MutationError error={save.error ?? clear.error ?? send.error} />
        </>
      )}
    </form>
  );
}
