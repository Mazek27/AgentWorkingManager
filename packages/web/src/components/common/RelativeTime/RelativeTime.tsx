import { Tip } from '@/components/ui/Tooltip';
import { untilText } from '@/lib/agents/invites';
import { absoluteTime, compactAgo, shortAgo, timeAgo } from '@/lib/format';

export type RelativeTimeFormat = 'ago' | 'short' | 'compact' | 'until';

const FORMATS: Record<RelativeTimeFormat, (iso: string, now: number) => string> = {
  /** `5 minutes ago` (`timeAgo`). */
  ago: timeAgo,
  /** `5m ago` / `now` (`shortAgo`). */
  short: shortAgo,
  /** `5m` / `42s` (`compactAgo`). */
  compact: compactAgo,
  /** `in 6 days` / `soon` for a future instant (`untilText`; `ago` would say `just now`). */
  until: untilText,
};

/**
 * A relative time (`<time dateTime>`) with the absolute local time as tooltip (D-13). `tooltip={false}` drops the
 * tooltip; a string replaces its text.
 */
export function RelativeTime({
  iso,
  now,
  format = 'ago',
  tooltip = true,
  className,
}: {
  iso: string;
  now: number;
  format?: RelativeTimeFormat;
  tooltip?: boolean | string;
  className?: string;
}) {
  const time = (
    <time dateTime={iso} {...(className ? { className } : {})}>
      {FORMATS[format](iso, now)}
    </time>
  );
  if (tooltip === false) return time;
  return <Tip content={typeof tooltip === 'string' ? tooltip : absoluteTime(iso)}>{time}</Tip>;
}
