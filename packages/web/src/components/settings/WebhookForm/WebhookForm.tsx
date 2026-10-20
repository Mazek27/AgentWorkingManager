import type { Webhook, WebhookFormat } from '@awm/shared';
import { WEBHOOK_FORMATS } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useCreateWebhook, useMe, useUpdateWebhook } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select, type SelectOption } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';
import {
  emptyForm,
  FORMAT_HINTS,
  FORMAT_LABELS,
  formFromWebhook,
  formProblems,
  isStatusEvent,
  presetFor,
  toCreateInput,
  toUpdatePatch,
  type WebhookFormState,
} from '@/lib/projects/webhooks';
import { EventsField } from './EventsField';
import { HeadersField } from './HeadersField';
import { SecretField } from './SecretField';
import { StatusFilterField } from './StatusFilterField';

const FORMAT_OPTIONS: ReadonlyArray<SelectOption<WebhookFormat>> = WEBHOOK_FORMATS.map((f) => ({
  value: f,
  label: FORMAT_LABELS[f],
}));

export interface WebhookFormProps {
  projectId: string;
  /** Omitted = create. */
  webhook?: Webhook;
  onDone: () => void;
}

/**
 * Create / edit a webhook (inside a dialog). The URL, secret and header values are write-only: on edit they show
 * as masked / names only, and are sent only when replaced or cleared.
 */
export function WebhookForm({ projectId, webhook, onDone }: WebhookFormProps) {
  const editing = !!webhook;
  const [s, setState] = useState<WebhookFormState>(() => (webhook ? formFromWebhook(webhook) : emptyForm()));
  const [touched, setTouched] = useState(false);
  const signedIn = !!useMe().data?.user;
  const create = useCreateWebhook(projectId);
  const update = useUpdateWebhook(projectId);
  const mutation = editing ? update : create;
  const set = (patch: Partial<WebhookFormState>) => setState((prev) => ({ ...prev, ...patch }));
  const problems = formProblems(s, editing);

  const setFormat = (format: WebhookFormat) => {
    const preset = presetFor(format);
    set(!editing && preset ? { format, ...preset } : { format });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (problems.length > 0) return;
    if (webhook) {
      const patch = toUpdatePatch(s, webhook);
      if (Object.keys(patch).length === 0) return onDone();
      update.mutate({ id: webhook.id, patch }, { onSuccess: onDone });
    } else {
      create.mutate(toCreateInput(s), { onSuccess: onDone });
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <FormField id="wh-name" label="Name">
        <Input id="wh-name" value={s.name} maxLength={100} onChange={(e) => set({ name: e.target.value })} autoFocus />
      </FormField>

      <FormField id="wh-url" label={editing ? 'Replace URL' : 'URL'}>
        {editing && <p className="mb-1 break-all font-mono text-xs text-muted">Current: {webhook.urlDisplay}</p>}
        <Input
          id="wh-url"
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder={editing ? 'Leave blank to keep the current URL' : 'https://...'}
          value={s.url}
          maxLength={2000}
          onChange={(e) => set({ url: e.target.value })}
        />
      </FormField>

      <FormField
        id="wh-format"
        label="Format"
        hint={
          <>
            {FORMAT_HINTS[s.format]}
            {!editing &&
              !s.personal &&
              s.format !== 'json' &&
              ' Preset: status changes to done / blocked and questions.'}
          </>
        }
      >
        <Select id="wh-format" value={s.format} onValueChange={setFormat} options={FORMAT_OPTIONS} />
      </FormField>

      {!editing && signedIn && (
        <div className="space-y-1">
          <Toggle pressed={s.personal} variant="button" onPressedChange={(personal) => set({ personal })}>
            Personal (only my notifications)
          </Toggle>
          {s.personal && (
            <p className="text-xs text-muted">
              Receives only the notifications routed to you, as configured in your notification settings.
            </p>
          )}
        </div>
      )}
      {!s.personal && <EventsField s={s} set={set} />}
      {!s.personal && s.events.some(isStatusEvent) && <StatusFilterField s={s} set={set} />}
      <SecretField s={s} set={set} webhook={webhook} />
      <HeadersField s={s} set={set} webhook={webhook} />

      {!editing && (
        <label className="inline-flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          Enabled
        </label>
      )}

      {touched && problems.length > 0 && (
        <ul role="alert" className="list-inside list-disc text-sm text-red-text">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <MutationError error={mutation.error} detailed />

      <div className="flex justify-end gap-2">
        <Button onClick={onDone}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={mutation.isPending}>
          {mutation.isPending ? 'Saving...' : editing ? 'Save' : 'Add webhook'}
        </Button>
      </div>
    </form>
  );
}
