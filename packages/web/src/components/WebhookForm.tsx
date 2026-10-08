import { useState } from 'react';
import type { FormEvent } from 'react';
import { STATUSES, WEBHOOK_FORMATS, WEBHOOK_LIMITS } from '@awm/shared';
import type { Webhook, WebhookEventType, WebhookFormat } from '@awm/shared';
import { ApiError } from '../api/client';
import { useCreateWebhook, useUpdateWebhook } from '../api/queries';
import { copyText } from '../lib/clipboard';
import { statusLabel } from '../lib/format';
import { btn, btnPrimary, input, label, mutedText } from '../lib/ui';
import {
  FORMAT_HINTS,
  FORMAT_LABELS,
  emptyForm,
  eventLabel,
  formFromWebhook,
  formProblems,
  generateSecret,
  groupWebhookEvents,
  isStatusEvent,
  presetFor,
  toCreateInput,
  toUpdatePatch,
  type WebhookFormState,
} from '../lib/webhooks';

const GROUPS = groupWebhookEvents();

/** Server 400 details (zod issues) as readable lines. */
function errorLines(err: unknown): string[] {
  if (!(err instanceof Error)) return [];
  if (err instanceof ApiError && Array.isArray(err.details)) {
    return (err.details as Array<{ path?: unknown[]; message?: string }>).map((i) =>
      [Array.isArray(i.path) && i.path.length > 0 ? i.path.join('.') : '', i.message ?? ''].filter(Boolean).join(': '),
    );
  }
  return [err.message];
}

const chip = (on: boolean) =>
  `rounded-full border px-2.5 py-0.5 text-xs font-medium ${
    on
      ? 'border-slate-900 bg-slate-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900'
      : 'border-slate-300 text-slate-600 hover:bg-slate-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800'
  }`;

/**
 * Create / edit a webhook (inside a Modal). The URL, secret and header values are write-only: on edit they show
 * as masked / names only, and are sent only when replaced or cleared.
 */
export function WebhookForm({ projectId, webhook, onDone }: { projectId: string; webhook?: Webhook; onDone: () => void }) {
  const editing = !!webhook;
  const [s, setState] = useState<WebhookFormState>(() => (webhook ? formFromWebhook(webhook) : emptyForm()));
  const [shownSecret, setShownSecret] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const create = useCreateWebhook(projectId);
  const update = useUpdateWebhook(projectId);
  const mutation = editing ? update : create;
  const set = (patch: Partial<WebhookFormState>) => setState((prev) => ({ ...prev, ...patch }));
  const problems = formProblems(s, editing);
  const statusFilterShown = s.events.some(isStatusEvent);

  const toggleEvent = (t: WebhookEventType) =>
    set({ events: s.events.includes(t) ? s.events.filter((x) => x !== t) : [...s.events, t] });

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

  const serverErrors = errorLines(mutation.error);

  return (
    <form onSubmit={submit} className="space-y-4">
      <div>
        <label className={label} htmlFor="wh-name">
          Name
        </label>
        <input id="wh-name" className={input} value={s.name} maxLength={100} onChange={(e) => set({ name: e.target.value })} autoFocus />
      </div>

      <div>
        <label className={label} htmlFor="wh-url">
          {editing ? 'Replace URL' : 'URL'}
        </label>
        {editing && <p className={`mb-1 break-all font-mono text-xs ${mutedText}`}>Current: {webhook.urlDisplay}</p>}
        <input
          id="wh-url"
          className={input}
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder={editing ? 'Leave blank to keep the current URL' : 'https://...'}
          value={s.url}
          maxLength={2000}
          onChange={(e) => set({ url: e.target.value })}
        />
      </div>

      <div>
        <label className={label} htmlFor="wh-format">
          Format
        </label>
        <select id="wh-format" className={input} value={s.format} onChange={(e) => setFormat(e.target.value as WebhookFormat)}>
          {WEBHOOK_FORMATS.map((f) => (
            <option key={f} value={f}>
              {FORMAT_LABELS[f]}
            </option>
          ))}
        </select>
        <p className={`mt-1 text-xs ${mutedText}`}>
          {FORMAT_HINTS[s.format]}
          {!editing && s.format !== 'json' && ' Preset: status changes to done / blocked and questions.'}
        </p>
      </div>

      <fieldset>
        <legend className={label}>Events ({s.events.length} selected)</legend>
        <div className="max-h-56 space-y-2 overflow-y-auto rounded-md border border-slate-200 p-2 dark:border-zinc-800">
          {GROUPS.map((g) => (
            <div key={g.label}>
              <p className={`text-xs font-semibold uppercase tracking-wide ${mutedText}`}>{g.label}</p>
              <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                {g.types.map((t) => (
                  <label key={t} className="inline-flex items-center gap-1.5 text-sm" title={t}>
                    <input type="checkbox" checked={s.events.includes(t)} onChange={() => toggleEvent(t)} />
                    {eventLabel(t)}
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </fieldset>

      {statusFilterShown && (
        <fieldset>
          <legend className={label}>Only status changes to (none selected = all)</legend>
          <div className="flex flex-wrap gap-2">
            {STATUSES.map((st) => {
              const on = s.toStatuses.includes(st);
              return (
                <button
                  key={st}
                  type="button"
                  aria-pressed={on}
                  className={chip(on)}
                  onClick={() => set({ toStatuses: on ? s.toStatuses.filter((x) => x !== st) : [...s.toStatuses, st] })}
                >
                  {statusLabel(st)}
                </button>
              );
            })}
          </div>
        </fieldset>
      )}

      <fieldset>
        <legend className={label}>Signing secret (X-AWM-Signature, optional)</legend>
        {editing && (
          <div className="mb-2 flex flex-wrap gap-3 text-sm">
            {(['keep', 'set', 'clear'] as const).map((m) => (
              <label key={m} className="inline-flex items-center gap-1.5">
                <input type="radio" name="wh-secret-mode" checked={s.secretMode === m} onChange={() => set({ secretMode: m, secret: '' })} />
                {m === 'keep' ? (webhook.hasSecret ? 'Keep current' : 'None') : m === 'set' ? 'Replace' : 'Clear'}
              </label>
            ))}
          </div>
        )}
        {s.secretMode === 'set' && (
          <div className="flex gap-2">
            <input
              className={`${input} font-mono`}
              type={shownSecret !== null && s.secret === shownSecret ? 'text' : 'password'}
              autoComplete="new-password"
              placeholder="At least 16 characters"
              value={s.secret}
              maxLength={256}
              onChange={(e) => set({ secret: e.target.value })}
            />
            <button
              type="button"
              className={btn}
              onClick={() => {
                const secret = generateSecret();
                setShownSecret(secret);
                set({ secret });
              }}
            >
              Generate
            </button>
          </div>
        )}
        {shownSecret !== null && s.secret === shownSecret && (
          <p className={`mt-1 text-xs ${mutedText}`}>
            Copy it now: it is never shown again after saving.{' '}
            <button type="button" className="underline" onClick={() => void copyText(shownSecret)}>
              Copy
            </button>
          </p>
        )}
      </fieldset>

      <fieldset>
        <legend className={label}>Custom headers (optional, max {WEBHOOK_LIMITS.maxHeaders}; values are write-only)</legend>
        {s.headersMode === 'keep' ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className={mutedText}>{webhook && webhook.headerNames.length > 0 ? webhook.headerNames.join(', ') : 'None'}</span>
            <button type="button" className={btn} onClick={() => set({ headersMode: 'replace' })}>
              {webhook && webhook.headerNames.length > 0 ? 'Replace headers' : 'Add headers'}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {s.headers.map((h, i) => (
              <div key={i} className="flex gap-2">
                <input
                  className={`${input} font-mono`}
                  placeholder="Authorization"
                  aria-label="Header name"
                  value={h.name}
                  maxLength={64}
                  onChange={(e) => set({ headers: s.headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
                />
                <input
                  className={`${input} font-mono`}
                  type="password"
                  autoComplete="off"
                  placeholder="value"
                  aria-label={`Value of ${h.name || 'header'}`}
                  value={h.value}
                  maxLength={1000}
                  onChange={(e) => set({ headers: s.headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })}
                />
                <button
                  type="button"
                  className={btn}
                  aria-label="Remove header"
                  onClick={() => set({ headers: s.headers.filter((_, j) => j !== i) })}
                >
                  x
                </button>
              </div>
            ))}
            <div className="flex gap-2">
              {s.headers.length < WEBHOOK_LIMITS.maxHeaders && (
                <button type="button" className={btn} onClick={() => set({ headers: [...s.headers, { name: '', value: '' }] })}>
                  Add header
                </button>
              )}
              {editing && (
                <button type="button" className={btn} onClick={() => set({ headersMode: 'keep', headers: formFromWebhook(webhook).headers })}>
                  Keep current
                </button>
              )}
            </div>
            {editing && <p className={`text-xs ${mutedText}`}>Saving replaces all headers; enter every value again (no rows = remove all).</p>}
          </div>
        )}
      </fieldset>

      {!editing && (
        <label className="inline-flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          Enabled
        </label>
      )}

      {touched && problems.length > 0 && (
        <ul role="alert" className="list-inside list-disc text-sm text-red-600 dark:text-red-400">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {serverErrors.length > 0 && (
        <ul role="alert" className="list-inside list-disc text-sm text-red-600 dark:text-red-400">
          {serverErrors.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}

      <div className="flex justify-end gap-2">
        <button type="button" className={btn} onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className={btnPrimary} disabled={mutation.isPending}>
          {mutation.isPending ? 'Saving...' : editing ? 'Save' : 'Add webhook'}
        </button>
      </div>
    </form>
  );
}
