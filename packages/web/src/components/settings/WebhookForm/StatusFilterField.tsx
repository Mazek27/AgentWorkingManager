import { STATUSES, type Status } from '@awm/shared';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/ToggleGroup';
import { statusLabel } from '@/lib/tasks/status';
import { legendClass, type WebhookFieldProps } from './fieldProps';

/** "Only status changes to" chips (shown while a status event is selected); none selected = every status. */
export function StatusFilterField({ s, set }: WebhookFieldProps) {
  return (
    <fieldset>
      <legend className={legendClass}>Only status changes to (none selected = all)</legend>
      <ToggleGroup
        type="multiple"
        variant="chip"
        value={s.toStatuses}
        onValueChange={(v) => set({ toStatuses: v as Status[] })}
      >
        {STATUSES.map((st) => (
          <ToggleGroupItem key={st} value={st}>
            {statusLabel(st)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </fieldset>
  );
}
