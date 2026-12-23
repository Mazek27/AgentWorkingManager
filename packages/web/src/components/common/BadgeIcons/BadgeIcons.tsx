import type { SubtaskModel } from '@awm/shared';
import { cn } from '@/lib/utils';

interface IconProps {
  className?: string;
}

const base = { 'aria-hidden': true, focusable: false } as const;

/** Needs input. */
export function QuestionIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.3" fill="none" />
      <path
        d="M4.6 4.7a1.5 1.5 0 1 1 2 1.4c-.4.2-.6.5-.6.9"
        stroke="currentColor"
        strokeWidth="1.3"
        fill="none"
        strokeLinecap="round"
      />
      <circle cx="6" cy="8.8" r=".7" fill="currentColor" />
    </svg>
  );
}

/** Overdue. */
export function WarningIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <path d="M6 1.5l4.8 8.6H1.2z" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinejoin="round" />
      <path d="M6 5v2.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="6" cy="8.6" r=".6" fill="currentColor" />
    </svg>
  );
}

/** Orphaned. */
export function DashedCircleIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <circle cx="6" cy="6" r="4.8" stroke="currentColor" strokeWidth="1.3" fill="none" strokeDasharray="2 1.6" />
    </svg>
  );
}

/** Agent idle. */
export function PauseIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <path d="M4 2.5v7M8 2.5v7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/** Accepted. */
export function CheckIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <path
        d="M2.5 6.4l2.3 2.3 4.7-5"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Effort. */
export function ClockIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <circle cx="6" cy="6" r="4.8" stroke="currentColor" strokeWidth="1.3" fill="none" />
      <path d="M6 3.4V6l1.8 1.2" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" />
    </svg>
  );
}

/** Milestone. */
export function FlagIcon({ className }: IconProps) {
  return (
    <svg {...base} width="10" height="11" viewBox="0 0 10 12" className={cn('shrink-0', className)}>
      <path
        d="M1.5 11V1.5h6l-1.5 2.5 1.5 2.5h-6"
        stroke="currentColor"
        strokeWidth="1.3"
        fill="none"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Restricted project. */
export function LockIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <rect x="2.2" y="5.4" width="7.6" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.3" fill="none" />
      <path d="M4 5.4V4a2 2 0 0 1 4 0v1.4" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" />
    </svg>
  );
}

/** Open project. */
export function GlobeIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <circle cx="6" cy="6" r="4.8" stroke="currentColor" strokeWidth="1.3" fill="none" />
      <path
        d="M1.2 6h9.6M6 1.2c1.6 1.5 1.6 7.1 0 9.6M6 1.2c-1.6 1.5-1.6 7.1 0 9.6"
        stroke="currentColor"
        strokeWidth="1.1"
        fill="none"
      />
    </svg>
  );
}

/** Filled bars (of 3) per model tier. shortcut: fable (top tier) is full like opus, colour and name tell them apart; add a 4th bar if the meter alone must rank them. */
export const MODEL_TIER_BARS: Record<SubtaskModel, 1 | 2 | 3> = { fable: 3, opus: 3, sonnet: 2, haiku: 1 };

const BARS = [
  { x: 0, y: 6, h: 4 },
  { x: 4, y: 3, h: 7 },
  { x: 8, y: 0, h: 10 },
] as const;

/** 3-bar tier meter: fable and opus full, sonnet 2 bars, haiku 1 bar. */
export function ModelMeter({ model, className }: IconProps & { model: SubtaskModel }) {
  const filled = MODEL_TIER_BARS[model];
  return (
    <svg {...base} width="10" height="10" viewBox="0 0 10 10" className={cn('shrink-0', className)}>
      {BARS.map((b, i) => (
        <rect
          key={b.x}
          x={b.x}
          y={b.y}
          width="2"
          height={b.h}
          rx=".5"
          fill="currentColor"
          opacity={i < filled ? undefined : 0.25}
        />
      ))}
    </svg>
  );
}

/** Agent stopping. */
export function StopIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <rect x="3" y="3" width="6" height="6" rx="1" fill="currentColor" />
    </svg>
  );
}

/** Archived task. */
export function ArchiveIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <rect x="1.5" y="2" width="9" height="2.4" rx="0.6" stroke="currentColor" strokeWidth="1.2" fill="none" />
      <path
        d="M2.5 4.4V10h7V4.4M4.8 6.6h2.4"
        stroke="currentColor"
        strokeWidth="1.2"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Started early (ahead of its blockers). */
export function ArrowIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <path
        d="M2 6h7.5M6.5 3l3 3-3 3"
        stroke="currentColor"
        strokeWidth="1.3"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Worker run failed. */
export function CrossIcon({ className }: IconProps) {
  return (
    <svg {...base} width="11" height="11" viewBox="0 0 12 12" className={cn('shrink-0', className)}>
      <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" />
    </svg>
  );
}
