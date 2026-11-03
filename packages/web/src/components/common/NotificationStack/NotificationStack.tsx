import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { MOTION_EASING } from '@/lib/motion';
import type { Notice } from '@/lib/notify/stackNotices';
import { cn } from '@/lib/utils';

/** Cards drawn at once (the front one readable, the rest peeking out behind it). */
export const STACK_VISIBLE = 3;
const PEEK_PX = 10;
const EXIT_MS = 260;

function NoticeCard({
  notice,
  onDismiss,
  onAction,
  front,
}: {
  notice: Notice;
  onDismiss: () => void;
  onAction: () => void;
  front: boolean;
}) {
  return (
    <div className="flex items-start gap-3 rounded-lg border border-line bg-surface p-3 shadow-lg">
      <div className="min-w-0 flex-1">
        <Badge tone={notice.tone} semantic>
          {notice.badge}
        </Badge>
        <p className="mt-1.5 truncate text-sm font-semibold text-fg">{notice.title}</p>
        {notice.text ? <p className="mt-0.5 line-clamp-2 text-[13px] text-fg-body">{notice.text}</p> : null}
        <div className="mt-2">
          <Link
            to={notice.action.href}
            onClick={onAction}
            tabIndex={front ? undefined : -1}
            className="text-[13px] font-semibold text-accent-text underline-offset-2 hover:underline"
          >
            {notice.action.label}
          </Link>
        </div>
      </div>
      <Button
        variant="icon"
        aria-label={`Dismiss: ${notice.title}`}
        tabIndex={front ? undefined : -1}
        onClick={onDismiss}
      >
        <Icon name="close" className="size-3.5" />
      </Button>
    </div>
  );
}

/**
 * Notification cards stacked behind each other (bottom-right on desktop, top on mobile). Only the front card is
 * readable; at most `STACK_VISIBLE` are drawn, the others scaled and offset, `aria-hidden` and `inert`. Dismissing (or
 * following the action) slides the front card out and the next moves up; the stack's height follows the front card.
 * With reduced motion cards swap without movement. `onDismiss` runs after the exit and should mark the notice read.
 */
export function NotificationStack({
  notices,
  onDismiss,
}: {
  notices: readonly Notice[];
  onDismiss: (id: string) => void;
}) {
  const reduced = useReducedMotion();
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const [frontHeight, setFrontHeight] = useState<number | undefined>(undefined);
  const frontEl = useRef<HTMLDivElement | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) clearTimeout(t);
      pending.clear();
    };
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      if (reduced) {
        onDismiss(id);
        return;
      }
      setLeaving((prev) => new Set(prev).add(id));
      const t = setTimeout(() => {
        timers.current.delete(t);
        setLeaving((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        onDismiss(id);
      }, EXIT_MS);
      timers.current.add(t);
    },
    [reduced, onDismiss],
  );

  const exiting = notices.filter((n) => leaving.has(n.id));
  const queue = notices.filter((n) => !leaving.has(n.id));
  const frontId = queue[0]?.id;

  // The stack is as tall as its front card (guarded: no ResizeObserver in old browsers / tests).
  useEffect(() => {
    const el = frontEl.current;
    if (!el) return;
    setFrontHeight(el.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setFrontHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [frontId]);

  if (notices.length === 0) return null;
  const drawn = queue.slice(0, STACK_VISIBLE);
  const transition = reduced
    ? undefined
    : `transform ${EXIT_MS}ms ${MOTION_EASING}, opacity ${EXIT_MS}ms ${MOTION_EASING}`;

  return (
    <section
      aria-label="Notifications"
      className="pointer-events-none fixed inset-x-4 top-2 z-50 md:inset-x-auto md:top-auto md:right-5 md:bottom-5 md:w-[360px]"
    >
      <div
        className="relative"
        style={{ height: frontHeight === undefined ? undefined : frontHeight + (drawn.length - 1) * PEEK_PX }}
      >
        {exiting.map((n) => (
          <div
            key={n.id}
            aria-hidden="true"
            inert
            className="pointer-events-none absolute inset-x-0 top-0"
            style={{ transform: 'translateX(120%)', opacity: 0, transition }}
          >
            <NoticeCard notice={n} front={false} onDismiss={() => {}} onAction={() => {}} />
          </div>
        ))}
        {drawn.map((n, i) => {
          const isFront = i === 0;
          const style: CSSProperties = {
            transform: `translateY(${i * PEEK_PX}px) scale(${1 - i * 0.05})`,
            transformOrigin: 'bottom center',
            zIndex: STACK_VISIBLE - i,
            transition,
            ...(isFront ? {} : { height: frontHeight, opacity: 1 - i * 0.25, overflow: 'hidden' }),
          };
          return (
            <div
              key={n.id}
              ref={isFront ? frontEl : undefined}
              className={cn('absolute inset-x-0 top-0', isFront ? 'pointer-events-auto' : 'pointer-events-none')}
              style={style}
              {...(isFront ? { 'aria-live': 'polite' as const } : { 'aria-hidden': true, inert: true })}
            >
              <NoticeCard notice={n} front={isFront} onDismiss={() => dismiss(n.id)} onAction={() => dismiss(n.id)} />
            </div>
          );
        })}
      </div>
    </section>
  );
}
