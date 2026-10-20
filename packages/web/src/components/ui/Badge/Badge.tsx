import { cva } from 'class-variance-authority';
import type { ComponentProps, ReactNode } from 'react';
import { Tip } from '@/components/ui/Tooltip';
import {
  BADGE_RING_CLASSES,
  BADGE_SOLID_CLASSES,
  BADGE_TONE_CLASSES,
  type BadgeTone,
  DOT_TONE_CLASSES,
  type DotTone,
} from '@/lib/common/tones';
import { cn } from '@/lib/utils';

/**
 * Badge / chip box (`padding 1px 8px; 12px; radius 999px`) in a `BadgeTone`. `semantic` (status, counts, "needs
 * input") is weight 600, descriptive chips stay 400; `mono` is the id chip (`#142`, JetBrains Mono 11px; `leading-4`
 * keeps the 16px line of `text-xs`). Shape says the kind of chip, colour says the state.
 *
 * The five chip families map onto the (opt-in, additive) props like this:
 * - **Alert** = tint + `semantic` + `icon` (icons from `components/common/BadgeIcons`, aria-hidden themselves).
 * - **State** = tint + `semantic` + `dot` (`dotPending` = the ringed CI-pending dot).
 * - **Priority** = `shape="square"` (+ `solid` for P0 = `tone="red" solid`, `ring` for P3).
 * - **Data** = `mono` + `ring` (`tone="neutral" ring` is transparent with the neutral data ring: `est M · 2h12`,
 *   `#142`; `tone="amber" ring` = overrun; a model tone + `ring` = model chip). `bare` = a measurement (the effort
 *   chip): no background, no ring, muted text (`tone="amber"` + `bare` = amber text, e.g. effort that ran on another model).
 * - **Meta** = plain tint (no extra prop).
 *
 * With none of `shape`, `ring`, `solid`, `bare`, `icon`, `dot` set the class string is exactly the v1 one.
 */
export const badgeVariants = cva('inline-flex items-center whitespace-nowrap rounded-full px-2 py-px text-xs', {
  variants: {
    tone: BADGE_TONE_CLASSES,
    semantic: { true: 'font-semibold', false: '' },
    mono: { true: 'font-mono text-[11px] leading-4', false: '' },
    /** `square` = Priority family; tailwind-merge drops `rounded-full`, `px-2` and `text-xs` of the base. */
    shape: { pill: '', square: 'rounded-[4px] px-[5px] font-mono text-[11px] leading-4 font-semibold' },
    /** Colour classes of `ring` / `solid` / `bare` are compound variants (they depend on the tone, see below). */
    ring: { true: '', false: '' },
    solid: { true: '', false: '' },
    bare: { true: '', false: '' },
    /** Leading slot: an icon pulls the left padding in to 6px, a dot keeps `px-2`; both get a 5px gap. */
    lead: { none: '', icon: 'gap-[5px] pl-1.5', dot: 'gap-[5px]' },
  },
  // Order matters (later classes win in tailwind-merge): ring, then solid (replaces the tint), then bare (overrides all).
  compoundVariants: [
    ...(Object.entries(BADGE_RING_CLASSES) as [BadgeTone, string][]).map(([tone, cls]) => ({
      tone,
      ring: true,
      class: cls,
    })),
    { tone: 'neutral', ring: true, class: 'bg-transparent' },
    ...(Object.entries(BADGE_SOLID_CLASSES) as [BadgeTone, string][]).map(([tone, cls]) => ({
      tone,
      solid: true,
      class: cls,
    })),
    { bare: true, class: 'bg-transparent shadow-none px-0.5 text-muted' },
    // A measurement that needs attention (effort ran on another model): amber text, still no box.
    { bare: true, tone: 'amber', class: 'text-amber-text' },
  ],
  defaultVariants: {
    tone: 'neutral',
    semantic: false,
    mono: false,
    shape: 'pill',
    ring: false,
    solid: false,
    bare: false,
    lead: 'none',
  },
});

/**
 * Outline colour of a pending (`dotPending`) dot, per `DotTone`. The CI-pending ring of the canvas is
 * `box-shadow: 0 0 0 1.5px <chip bg>, 0 0 0 2.5px <dot colour>`; a 1px outline offset by 1.5px draws the same thing
 * (the offset shows the chip background through) with static classes and without a per-tone chip-colour map.
 */
const DOT_OUTLINE_CLASSES: Record<DotTone, string> = {
  live: 'outline-green',
  idle: 'outline-dot-idle',
  'idle-attention': 'outline-amber',
  stale: 'outline-red',
  waiting: 'outline-purple',
  accent: 'outline-accent',
  purple: 'outline-purple',
  green: 'outline-green',
  amber: 'outline-amber',
  red: 'outline-red',
  neutral: 'outline-col-todo',
  todo: 'outline-col-todo',
  connecting: 'outline-amber',
  offline: 'outline-red',
};

export type BadgeShape = 'pill' | 'square';

export interface BadgeProps extends Omit<ComponentProps<'span'>, 'title'> {
  tone?: BadgeTone;
  semantic?: boolean;
  mono?: boolean;
  /** `square` = Priority family (4px radius, mono 11px, weight 600). Default `pill`. */
  shape?: BadgeShape;
  /** 1px inset ring in the tone's colour (Data family). With `tone="neutral"` the background turns transparent. */
  ring?: boolean;
  /** Filled background + white text (`BADGE_SOLID_CLASSES`); ignored for a tone without a solid entry. */
  solid?: boolean;
  /** Measurement (effort chip): no background, no ring, `px-0.5`, muted text; overrides tone / ring / solid colours. */
  bare?: boolean;
  /** Leading icon (Alert family), rendered before the children. Wins over `dot` when both are given. */
  icon?: ReactNode;
  /** Leading 6px dot in this tone (State family). Ignored when `icon` is set. */
  dot?: DotTone;
  /** Rings the dot in its own colour with a 1.5px gap (CI pending). Only with `dot`. */
  dotPending?: boolean;
  /** Pulses the dot only (`animate-pulse`), never the text: a live run. Only with `dot`. */
  dotPulse?: boolean;
  /** Tooltip (replaces `title`). */
  tip?: ReactNode;
}

export function Badge({
  tone = 'neutral',
  semantic = false,
  mono = false,
  shape = 'pill',
  ring = false,
  solid = false,
  bare = false,
  icon,
  dot,
  dotPending = false,
  dotPulse = false,
  tip,
  className,
  children,
  ...rest
}: BadgeProps) {
  const hasIcon = icon != null && icon !== false;
  const lead = hasIcon ? 'icon' : dot ? 'dot' : 'none';
  const leading = hasIcon
    ? icon
    : dot && (
        <span
          aria-hidden="true"
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            DOT_TONE_CLASSES[dot],
            dotPulse && 'animate-pulse',
            dotPending && ['outline-1 outline-offset-[1.5px]', DOT_OUTLINE_CLASSES[dot]],
          )}
        />
      );
  return (
    <Tip content={tip}>
      <span
        className={cn(badgeVariants({ tone, semantic, mono, shape, ring, solid, bare, lead }), className)}
        {...rest}
      >
        {leading}
        {children}
      </span>
    </Tip>
  );
}
