import { WEBHOOK_LIMITS, type Webhook } from '@awm/shared';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { formFromWebhook, type HeaderRow } from '@/lib/projects/webhooks';
import { legendClass, type WebhookFieldProps } from './fieldProps';

/**
 * Custom headers: on edit the stored names only ("keep") until "Replace headers"; then name / value rows (values
 * are write-only, so saving replaces all headers).
 */
export function HeadersField({ s, set, webhook }: WebhookFieldProps & { webhook?: Webhook }) {
  const setRow = (i: number, patch: Partial<HeaderRow>) =>
    set({ headers: s.headers.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const stored = webhook?.headerNames ?? [];
  return (
    <fieldset>
      <legend className={legendClass}>
        Custom headers (optional, max {WEBHOOK_LIMITS.maxHeaders}; values are write-only)
      </legend>
      {s.headersMode === 'keep' ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">{stored.length > 0 ? stored.join(', ') : 'None'}</span>
          <Button onClick={() => set({ headersMode: 'replace' })}>
            {stored.length > 0 ? 'Replace headers' : 'Add headers'}
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          {s.headers.map((h, i) => (
            <div key={i} className="flex gap-2">
              <Input
                className="font-mono"
                placeholder="Authorization"
                aria-label="Header name"
                value={h.name}
                maxLength={64}
                onChange={(e) => setRow(i, { name: e.target.value })}
              />
              <Input
                className="font-mono"
                type="password"
                autoComplete="off"
                placeholder="value"
                aria-label={`Value of ${h.name || 'header'}`}
                value={h.value}
                maxLength={1000}
                onChange={(e) => setRow(i, { value: e.target.value })}
              />
              <Button aria-label="Remove header" onClick={() => set({ headers: s.headers.filter((_, j) => j !== i) })}>
                x
              </Button>
            </div>
          ))}
          <div className="flex gap-2">
            {s.headers.length < WEBHOOK_LIMITS.maxHeaders && (
              <Button onClick={() => set({ headers: [...s.headers, { name: '', value: '' }] })}>Add header</Button>
            )}
            {webhook && (
              <Button onClick={() => set({ headersMode: 'keep', headers: formFromWebhook(webhook).headers })}>
                Keep current
              </Button>
            )}
          </div>
          {webhook && (
            <p className="text-xs text-muted">
              Saving replaces all headers; enter every value again (no rows = remove all).
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}
