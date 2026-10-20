import type { TaskWatcher } from '@awm/shared';
import { useMe, useTaskWatchers, useToggleWatch } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';

export interface WatchButtonViewProps {
  watchers: readonly Pick<TaskWatcher, 'userId' | 'userName'>[];
  watching: boolean;
  /** A named user is signed in (anonymous viewers cannot watch). */
  signedIn: boolean;
  pending?: boolean;
  onToggle: () => void;
}

const MAX_NAMES = 10;

function watchersTip(watchers: WatchButtonViewProps['watchers']): string {
  if (watchers.length === 0) return 'No one watches this task';
  const names = watchers.slice(0, MAX_NAMES).map((w) => w.userName);
  const more = watchers.length - names.length;
  return `Watched by ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Pure view: Watch / Watching toggle with the watcher count (a Data square ring). */
export function WatchButtonView({ watchers, watching, signedIn, pending = false, onToggle }: WatchButtonViewProps) {
  const tip = signedIn ? watchersTip(watchers) : 'Sign in as a user to watch tasks';
  return (
    <Tip content={tip}>
      <span className="inline-flex">
        <Button
          aria-pressed={signedIn ? watching : undefined}
          aria-label={`${watching ? 'Watching' : 'Watch'}, ${watchers.length} watchers`}
          disabled={!signedIn || pending}
          onClick={onToggle}
        >
          <Icon name={watching ? 'eye' : 'eye-off'} className="size-3.5" /> {watching ? 'Watching' : 'Watch'}
          <Badge shape="square" mono ring>
            {watchers.length}
          </Badge>
        </Button>
      </span>
    </Tip>
  );
}

/** Watch toggle of the task page; live through `watchers.changed`. */
export function WatchButton({ taskId }: { taskId: string }) {
  const me = useMe();
  const watchers = useTaskWatchers(taskId);
  const toggle = useToggleWatch();
  const watching = watchers.data?.watching ?? false;
  return (
    <div className="flex flex-col items-end gap-1">
      <WatchButtonView
        watchers={watchers.data?.watchers ?? []}
        watching={watching}
        signedIn={!!me.data?.user}
        pending={toggle.isPending}
        onToggle={() => toggle.mutate({ taskId, watch: !watching })}
      />
      <MutationError error={toggle.error} prefix="Could not update watching: " />
    </div>
  );
}
