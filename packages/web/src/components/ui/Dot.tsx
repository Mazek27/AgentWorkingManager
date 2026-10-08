import { DOT_TONE_CLASSES, type DotTone } from '../../lib/tones';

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
      className={`inline-block shrink-0 ${square ? 'size-2.5 rounded-[3px]' : 'size-2 rounded-full'} ${DOT_TONE_CLASSES[tone]} ${className}`}
      title={title}
      aria-hidden={title ? undefined : true}
    />
  );
}
