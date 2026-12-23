import type { CounterState, NumberReservation } from '@awm/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useCounters, useMe, useReleaseReservation, useSetCounterFloor } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Loading } from '@/components/common/Loading';
import { RelativeTime } from '@/components/common/RelativeTime';
import { SectionCard } from '@/components/common/SectionCard';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch';
import { useConfirm } from '@/hooks/useConfirm';
import { useTick } from '@/hooks/useTick';
import { taskPath } from '@/lib/nav/hrefs';

/** Release reasons as shown in the list (CONTRACT "Number reservations"). */
const RELEASE_REASON_LABELS: Record<NonNullable<NumberReservation['releaseReason']>, string> = {
  released: 'released',
  superseded: 'superseded',
  merged: 'merged',
  task_done: 'task done',
  task_deleted: 'task deleted',
};

function ReservationRow({
  r,
  projectId,
  now,
  onRelease,
}: {
  r: NumberReservation;
  projectId: string;
  now: number;
  onRelease?: (r: NumberReservation) => void;
}) {
  const released = r.status === 'released';
  return (
    <tr className={released ? 'text-muted opacity-60' : ''} data-reservation={r.id}>
      <td className="py-1.5 pr-3 font-mono">{r.value}</td>
      <td className="py-1.5 pr-3">
        {r.taskKey ? (
          r.taskId ? (
            <Link to={taskPath(projectId, r.taskId)} className="font-mono text-[11px] hover:underline">
              {r.taskKey}
            </Link>
          ) : (
            <span className="font-mono text-[11px]">{r.taskKey}</span>
          )
        ) : (
          <span className="text-muted">-</span>
        )}
      </td>
      <td className="py-1.5 pr-3">
        <span className="font-semibold">{r.agent?.name ?? '-'}</span>
        {r.agent?.staleAt && !released && (
          <Badge tone="amber" semantic className="ml-1.5">
            stale
          </Badge>
        )}
      </td>
      <td className="py-1.5 pr-3">{r.note ?? ''}</td>
      <td className="whitespace-nowrap py-1.5 pr-3 text-muted">
        <RelativeTime iso={r.createdAt} now={now} format="short" />
      </td>
      <td className="py-1.5 text-right">
        {released ? (
          <span className="text-xs">{RELEASE_REASON_LABELS[r.releaseReason ?? 'released']}</span>
        ) : (
          onRelease && (
            <Button size="sm" variant="secondary" onClick={() => onRelease(r)}>
              Release
            </Button>
          )
        )}
      </td>
    </tr>
  );
}

/** Admin-only inline editor of a counter's floor (the only way to lower it, e.g. after a number that never merged). */
function FloorEditor({ projectId, counter }: { projectId: string; counter: CounterState }) {
  const [value, setValue] = useState<string | null>(null);
  const set = useSetCounterFloor(projectId);
  if (value === null) {
    return (
      <Button size="sm" variant="secondary" onClick={() => setValue(counter.floor ?? '')}>
        Set floor
      </Button>
    );
  }
  return (
    <form
      className="flex items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        set.mutate({ name: counter.name, floor: value }, { onSuccess: () => setValue(null) });
      }}
    >
      <Input
        size="xs"
        mono
        inline
        aria-label={`Floor of ${counter.name}`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <Button size="sm" type="submit" disabled={set.isPending || !value.trim()}>
        Save
      </Button>
      <Button size="sm" variant="secondary" type="button" onClick={() => setValue(null)}>
        Cancel
      </Button>
      {set.error && <span className="text-xs text-red-text">{set.error.message}</span>}
    </form>
  );
}

/** Presentational list: per counter its name, kind, current and next value and a table of reservations. `onRelease` set = the viewer may release. */
export function CounterList({
  counters,
  projectId,
  now,
  onRelease,
  canSetFloor,
}: {
  counters: readonly CounterState[];
  projectId: string;
  now: number;
  onRelease?: (r: NumberReservation) => void;
  /** Admin: show the floor editor. */
  canSetFloor?: boolean;
}) {
  if (counters.length === 0) {
    return (
      <p className="text-muted">
        No counters yet. Agents reserve migration numbers, protocol versions and plugin versions with{' '}
        <code className="font-mono">reserve_number</code>.
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-3">
      {counters.map((c) => (
        <li
          key={c.name}
          className="flex flex-col gap-2 rounded-board border border-divider px-3.5 py-3 text-[13px]"
          data-counter={c.name}
        >
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="font-mono text-xs font-bold">{c.name}</span>
            <Badge>{c.kind}</Badge>
            <span>
              <span className="text-muted">current </span>
              <span className="font-mono">{c.current ?? '-'}</span>
            </span>
            <span>
              <span className="text-muted">floor </span>
              <span className="font-mono">{c.floor ?? '-'}</span>
            </span>
            <span>
              <span className="text-muted">next </span>
              {c.next ? (
                <span className="font-mono">{c.next}</span>
              ) : (
                <span className="text-muted">not seeded yet</span>
              )}
            </span>
            {canSetFloor && <FloorEditor projectId={projectId} counter={c} />}
          </div>
          {c.reservations.length > 0 ? (
            <table className="w-full text-left text-xs" aria-label={`Reservations of ${c.name}`}>
              <thead className="text-muted">
                <tr>
                  <th className="pb-1 pr-3 font-medium">Value</th>
                  <th className="pb-1 pr-3 font-medium">Task</th>
                  <th className="pb-1 pr-3 font-medium">Agent</th>
                  <th className="pb-1 pr-3 font-medium">Note</th>
                  <th className="pb-1 pr-3 font-medium">Reserved</th>
                  <th className="pb-1" />
                </tr>
              </thead>
              <tbody>
                {c.reservations.map((r) => (
                  <ReservationRow
                    key={r.id}
                    r={r}
                    projectId={projectId}
                    now={now}
                    {...(onRelease ? { onRelease } : {})}
                  />
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-xs text-muted">No open reservations.</p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * "Counters" section of the Settings tab: the project's number counters (migration, protocol, plugin-version, ...) with
 * current / next value and open reservations; "Show released" adds the newest released ones. Release is hidden for viewers.
 * Updates live via `reservation.changed`.
 */
export function CountersSection({ projectId }: { projectId: string }) {
  const [showReleased, setShowReleased] = useState(false);
  const counters = useCounters(projectId, { includeReleased: showReleased });
  const me = useMe();
  const release = useReleaseReservation(projectId);
  const confirm = useConfirm<NumberReservation>();
  const now = useTick();
  // Anonymous (local owner) has user null and may release; only a signed-in viewer may not.
  const canRelease = !!me.data && me.data.user?.role !== 'viewer';
  return (
    <SectionCard
      id="counters"
      title="Counters"
      intro="Numbers agents reserve with reserve_number so parallel tasks do not collide: migration numbers, protocol versions, plugin versions."
      action={
        <label className="flex items-center gap-2 text-[13px] text-muted">
          <Switch checked={showReleased} onCheckedChange={setShowReleased} aria-label="Show released reservations" />
          Show released
        </label>
      }
    >
      {counters.isPending ? (
        <Loading />
      ) : counters.error ? (
        <p className="text-sm text-red-text">Could not load counters: {counters.error.message}</p>
      ) : (
        <CounterList
          counters={counters.data?.counters ?? []}
          projectId={projectId}
          now={now}
          canSetFloor={!!me.data?.canManageUsers}
          {...(canRelease ? { onRelease: (r: NumberReservation) => confirm.ask(r) } : {})}
        />
      )}
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Release reservation"
        confirmLabel="Release"
        mutation={release}
        onConfirm={() => confirm.target && release.mutate(confirm.target.id, { onSuccess: confirm.close })}
      >
        Release <span className="font-mono">{confirm.target?.value}</span> of{' '}
        <span className="font-mono">{confirm.target?.counter}</span>
        {confirm.target?.taskKey ? ` (${confirm.target.taskKey})` : ''}? The number can be reserved again; the holder
        may still be using it.
      </ConfirmDialog>
    </SectionCard>
  );
}
