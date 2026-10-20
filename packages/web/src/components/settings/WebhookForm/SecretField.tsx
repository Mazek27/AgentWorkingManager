import type { Webhook } from '@awm/shared';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { copyText } from '@/lib/browser/clipboard';
import { generateSecret } from '@/lib/projects/webhooks';
import { legendClass, type WebhookFieldProps } from './fieldProps';

const MODE_LABEL = { set: 'Replace', clear: 'Clear' } as const;

/**
 * Signing secret: keep / replace / clear on edit; a generated secret is shown in clear text (with Copy) until
 * it is edited, since it is never shown again after saving.
 */
export function SecretField({ s, set, webhook }: WebhookFieldProps & { webhook?: Webhook }) {
  const [shownSecret, setShownSecret] = useState<string | null>(null);
  const shown = shownSecret !== null && s.secret === shownSecret;
  return (
    <fieldset>
      <legend className={legendClass}>Signing secret (X-AWM-Signature, optional)</legend>
      {webhook && (
        <div className="mb-2 flex flex-wrap gap-3 text-sm">
          {(['keep', 'set', 'clear'] as const).map((m) => (
            <label key={m} className="inline-flex items-center gap-1.5">
              <input
                type="radio"
                name="wh-secret-mode"
                checked={s.secretMode === m}
                onChange={() => set({ secretMode: m, secret: '' })}
              />
              {m === 'keep' ? (webhook.hasSecret ? 'Keep current' : 'None') : MODE_LABEL[m]}
            </label>
          ))}
        </div>
      )}
      {s.secretMode === 'set' && (
        <div className="flex gap-2">
          <Input
            className="font-mono"
            type={shown ? 'text' : 'password'}
            autoComplete="new-password"
            placeholder="At least 16 characters"
            value={s.secret}
            maxLength={256}
            onChange={(e) => set({ secret: e.target.value })}
          />
          <Button
            onClick={() => {
              const secret = generateSecret();
              setShownSecret(secret);
              set({ secret });
            }}
          >
            Generate
          </Button>
        </div>
      )}
      {shown && (
        <p className="mt-1 text-xs text-muted">
          Copy it now: it is never shown again after saving.{' '}
          <button type="button" className="underline" onClick={() => void copyText(shownSecret)}>
            Copy
          </button>
        </p>
      )}
    </fieldset>
  );
}
