import type { WebhookEventType } from '@awm/shared';
import { Tip } from '@/components/ui/Tooltip';
import { eventLabel, groupWebhookEvents } from '@/lib/projects/webhooks';
import { legendClass, type WebhookFieldProps } from './fieldProps';

const GROUPS = groupWebhookEvents();

/** The event picker: checkboxes grouped by activity type in a scrolling box. */
export function EventsField({ s, set }: WebhookFieldProps) {
  const toggle = (t: WebhookEventType) =>
    set({ events: s.events.includes(t) ? s.events.filter((x) => x !== t) : [...s.events, t] });
  return (
    <fieldset>
      <legend className={legendClass}>Events ({s.events.length} selected)</legend>
      <div className="max-h-56 space-y-2 overflow-y-auto rounded-ctl border border-line p-2">
        {GROUPS.map((g) => (
          <div key={g.label}>
            <p className="text-xs font-semibold uppercase tracking-wide text-muted">{g.label}</p>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {g.types.map((t) => (
                <Tip key={t} content={t}>
                  <label className="inline-flex items-center gap-1.5 text-sm">
                    <input type="checkbox" checked={s.events.includes(t)} onChange={() => toggle(t)} />
                    {eventLabel(t)}
                  </label>
                </Tip>
              ))}
            </div>
          </div>
        ))}
      </div>
    </fieldset>
  );
}
