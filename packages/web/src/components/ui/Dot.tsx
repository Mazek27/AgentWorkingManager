/**
 * Dot tones (8px circles): agent states (`live`, `idle` grey next to a name, `idle-attention` amber on Overview /
 * Agents / Projects, `stale` red, `waiting` purple), status / activity hues (`accent` claim / in progress,
 * `purple` question, `green` done, `amber` blocked, `neutral` other, `todo` column grey) and the live-updates
 * footer (`connecting`, `offline`).
 */
export type DotTone =
  | 'live'
  | 'idle'
  | 'idle-attention'
  | 'stale'
  | 'waiting'
  | 'accent'
  | 'purple'
  | 'green'
  | 'amber'
  | 'red'
  | 'neutral'
  | 'todo'
  | 'connecting'
  | 'offline';

export const DOT_TONES: Record<DotTone, string> = {
  live: 'bg-green',
  idle: 'bg-dot-idle',
  'idle-attention': 'bg-amber',
  stale: 'bg-red',
  waiting: 'bg-purple',
  accent: 'bg-accent',
  purple: 'bg-purple',
  green: 'bg-green',
  amber: 'bg-amber',
  red: 'bg-red',
  neutral: 'bg-col-todo',
  todo: 'bg-col-todo',
  connecting: 'bg-amber animate-pulse',
  offline: 'bg-red',
};

/** 8px circle; `square` = the 10px column colour square (radius 3px). */
export function Dot({
  tone,
  title,
  square = false,
  className = '',
}: {
  tone: DotTone;
  title?: string;
  square?: boolean;
  className?: string;
}) {
  return (
    <span
      className={`inline-block shrink-0 ${square ? 'size-2.5 rounded-[3px]' : 'size-2 rounded-full'} ${DOT_TONES[tone]} ${className}`}
      title={title}
      aria-hidden={title ? undefined : true}
    />
  );
}
