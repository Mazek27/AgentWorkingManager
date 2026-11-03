import type { ProjectChanges } from '@awm/shared';
import { useEffect, useMemo, useState } from 'react';
import { useMe, useProjectChanges, useProjects } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { cardVariants } from '@/components/ui/Card';
import { NumberTicker } from '@/components/ui/NumberTicker';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useTick } from '@/hooks/useTick';
import {
  type ChangeRow,
  type ChangeTone,
  changeRows,
  isQuiet,
  mergeChanges,
  readVisit,
  resolveSince,
  writeVisit,
} from '@/lib/changes';
import { COLLAPSE_MS, MOTION_EASING } from '@/lib/motion';
import { cn } from '@/lib/utils';

const TONE_CLASS: Record<ChangeTone, string> = {
  good: 'text-green-text',
  bad: 'text-red-text',
  neutral: 'text-muted',
};
const STAGGER_MS = 60;

function Arrow({ direction, tone }: { direction: 'up' | 'down'; tone: ChangeTone }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={cn('size-3.5 shrink-0', TONE_CLASS[tone])}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={direction === 'up' ? 'M12 19V5M5 12l7-7 7 7' : 'M12 5v14M5 12l7 7 7-7'} />
    </svg>
  );
}

/** One summary row: label, ticking value, tone arrow and the comparison text. It slides in after `index` * stagger. */
function Row({ row, index, entered, reduced }: { row: ChangeRow; index: number; entered: boolean; reduced: boolean }) {
  return (
    <li
      data-tone={row.tone}
      className={cn(
        'flex items-baseline gap-2 border-t border-line px-1 py-2 first:border-t-0',
        !reduced && 'transition-[opacity,transform]',
        !entered && 'translate-y-2 opacity-0',
      )}
      style={
        reduced
          ? undefined
          : {
              transitionDuration: `${COLLAPSE_MS}ms`,
              transitionTimingFunction: MOTION_EASING,
              transitionDelay: `${index * STAGGER_MS}ms`,
            }
      }
    >
      <span className="min-w-0 flex-1 text-[13px]">{row.label}</span>
      <span className="text-base font-semibold tabular-nums">
        <NumberTicker value={row.value} {...(row.format ? { format: row.format } : {})} delay={index * STAGGER_MS} />
      </span>
      <span className={cn('flex w-36 shrink-0 items-center gap-1 text-xs', TONE_CLASS[row.tone])}>
        {row.direction ? <Arrow direction={row.direction} tone={row.tone} /> : null}
        <span className="truncate">{row.change}</span>
      </span>
    </li>
  );
}

/** The card body for an already loaded window (also what the tests render). */
export function ChangeSummaryView({
  changes,
  now,
  firstVisit = false,
}: {
  changes: ProjectChanges;
  now: number;
  firstVisit?: boolean;
}) {
  const reduced = useReducedMotion();
  const [entered, setEntered] = useState(reduced);
  useEffect(() => {
    if (reduced) {
      setEntered(true);
      return;
    }
    const id = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(id);
  }, [reduced]);
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <h2 id="overview-changes" className="text-base font-semibold">
          What's changed
        </h2>
        <span className="text-xs text-muted">
          {firstVisit ? (
            'last 24 hours'
          ) : (
            <>
              since <RelativeTime iso={changes.since} now={now} />
            </>
          )}
        </span>
      </div>
      {isQuiet(changes) ? (
        <p className="text-[13px] text-muted">Nothing changed in this window.</p>
      ) : (
        <ul className="flex flex-col">
          {changeRows(changes).map((row, i) => (
            <Row key={row.key} row={row} index={i} entered={entered} reduced={reduced} />
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * Overview "What's changed" card: counters since the user's last visit (`lastSeenAt` of the signed-in user, else the
 * browser's stored visit, else the last 24 hours) against the previous window of the same length, summed over the
 * projects. The visit is stored when the tab is hidden or closed; `since` is fixed once `/api/auth/me` is known.
 */
export function ChangeSummaryCard() {
  const me = useMe();
  const projects = useProjects();
  const now = useTick(60_000);
  const [resolved, setResolved] = useState<{ since: string; firstVisit: boolean } | null>(null);
  useEffect(() => {
    if (resolved || !me.isSuccess) return;
    setResolved(resolveSince(me.data.user?.lastSeenAt ?? readVisit(), Date.now()));
  }, [resolved, me.isSuccess, me.data]);
  useEffect(() => {
    const save = () => writeVisit(Date.now());
    const onHide = () => {
      if (document.visibilityState === 'hidden') save();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', save);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', save);
    };
  }, []);

  const ids = useMemo(() => (projects.data ?? []).map((p) => p.id), [projects.data]);
  const results = useProjectChanges(ids, resolved?.since ?? null);
  const merged = mergeChanges(results.flatMap((r) => (r.data ? [r.data] : [])));
  if (!merged) return null;
  return (
    <section
      aria-labelledby="overview-changes"
      className={cardVariants({ className: 'flex min-w-0 flex-col gap-2 px-5 py-3.5' })}
    >
      <ChangeSummaryView changes={merged} now={now} firstVisit={resolved?.firstVisit ?? false} />
    </section>
  );
}
