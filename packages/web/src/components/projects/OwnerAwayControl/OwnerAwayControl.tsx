import type { Project } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Dot } from '@/components/ui/Dot';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { Switch } from '@/components/ui/Switch';
import { useTick } from '@/hooks/useTick';
import { ownerAwayActive } from '@/lib/projects/projects';

/** ISO -> the local `YYYY-MM-DDTHH:mm` a `datetime-local` input takes. */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Header button "Owner away": a popover with the switch and an optional end. */
export function OwnerAwayControl({ project }: { project: Project }) {
  const now = useTick();
  const active = ownerAwayActive(project, now);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="compact" className="shrink-0 gap-1.5">
          {active && <Dot tone="amber" />}
          Owner away
          {active && <span className="sr-only"> (on)</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-3">
        <OwnerAwayPanel project={project} />
      </PopoverContent>
    </Popover>
  );
}

export function OwnerAwayPanel({ project }: { project: Project }) {
  const now = useTick();
  const update = useUpdateProject();
  const active = ownerAwayActive(project, now);
  const [end, setEnd] = useState(() =>
    active && project.ownerAway?.until ? toLocalInput(project.ownerAway.until) : '',
  );
  const past = end !== '' && Date.parse(end) <= now;
  const save = (on: boolean) =>
    update.mutate({
      id: project.id,
      patch: { ownerAway: on ? { until: end ? new Date(end).toISOString() : null } : null },
    });
  const saveEnd = (e: FormEvent) => {
    e.preventDefault();
    if (active && !past) save(true);
  };
  return (
    <form onSubmit={saveEnd} className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor="owner-away-switch">Owner away</Label>
        <Switch
          id="owner-away-switch"
          checked={active}
          disabled={update.isPending || (!active && past)}
          onCheckedChange={save}
        />
      </div>
      <Label htmlFor="owner-away-until">Until (optional)</Label>
      <Input id="owner-away-until" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
      {past && <p className="text-xs text-red-text">That time has passed.</p>}
      {active && (
        <Button type="submit" size="sm" disabled={update.isPending || past}>
          Save end time
        </Button>
      )}
      <p className="text-xs text-muted">
        While away, agents go on with their recommended option; you confirm or overturn it later.
      </p>
      <MutationError error={update.error} />
    </form>
  );
}
