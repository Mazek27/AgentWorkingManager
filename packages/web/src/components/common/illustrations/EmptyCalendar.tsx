/*
 * Copyright (c) 2026 Florian Höller (adfects). MIT License.
 * Adapted from affectUI, https://github.com/flohoeller/affectui (EmptyCalendar, empty-calendar.tsx).
 */

/** Three stacked calendar cards with nothing scheduled and a disabled join button. Decorative. */
export function EmptyCalendar({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 300 200" className={className} aria-hidden="true" focusable="false">
      {/* Back card */}
      <rect
        x="84"
        y="18"
        width="160"
        height="120"
        rx="14"
        className="fill-surface-muted stroke-line-input"
        strokeWidth="1"
      />
      {/* Middle card */}
      <rect
        x="68"
        y="30"
        width="160"
        height="120"
        rx="14"
        className="fill-surface-muted stroke-line-input"
        strokeWidth="1"
      />
      {/* Front card */}
      <rect x="50" y="44" width="200" height="136" rx="14" className="fill-surface stroke-line-input" strokeWidth="1" />
      <rect x="50" y="44" width="200" height="34" rx="14" className="fill-col-bg" />
      <rect x="50" y="64" width="200" height="14" className="fill-col-bg" />
      <rect x="70" y="56" width="70" height="8" rx="4" className="fill-muted" />
      {/* Empty badge */}
      <rect x="196" y="54" width="40" height="16" rx="8" className="fill-chip" />
      <rect x="205" y="60" width="22" height="4" rx="2" className="fill-muted" />
      {/* Week grid, all blank */}
      {[0, 1, 2, 3, 4, 5, 6].map((c) => (
        <rect key={`h${c}`} x={70 + c * 24} y="92" width="16" height="4" rx="2" className="fill-dot-idle" />
      ))}
      {[0, 1, 2, 3, 4, 5, 6].map((c) => (
        <rect
          key={`d${c}`}
          x={70 + c * 24}
          y="106"
          width="16"
          height="16"
          rx="4"
          fill="none"
          className="stroke-dot-idle"
          strokeWidth="1"
        />
      ))}
      {/* Disabled join button */}
      <rect x="70" y="138" width="160" height="26" rx="13" className="fill-chip" />
      <rect x="112" y="147" width="76" height="8" rx="4" className="fill-muted" />
    </svg>
  );
}
