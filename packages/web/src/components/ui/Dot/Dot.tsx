import { DOT_TONE_CLASSES, type DotTone } from '@/lib/tones';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/Tooltip';

/**
 * 8px circle; `square` = the 10px column colour square (radius 3px). With a `label` the dot is an image
 * (`role="img"`, `aria-label`) with the same text as tooltip; without one it is decorative (`aria-hidden`).
 */
export function Dot({
  tone,
  label,
  title,
  square = false,
  className,
}: {
  tone: DotTone;
  label?: string;
  /** @deprecated Transitional alias of `label` (WCR-11 removes it). */
  title?: string;
  square?: boolean;
  className?: string;
}) {
  const name = label ?? title;
  const dot = (
    <span
      className={cn('inline-block shrink-0', square ? 'size-2.5 rounded-[3px]' : 'size-2 rounded-full', DOT_TONE_CLASSES[tone], className)}
      role={name ? 'img' : undefined}
      aria-label={name || undefined}
      aria-hidden={name ? undefined : true}
    />
  );
  return <Tip content={name}>{dot}</Tip>;
}
