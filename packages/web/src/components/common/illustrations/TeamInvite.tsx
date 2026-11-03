/*
 * Copyright (c) 2026 Florian Höller (adfects). MIT License.
 * Adapted from affectUI, https://github.com/flohoeller/affectui (TeamInvite, team-invite.tsx).
 */

const css = `
@keyframes ti-flow { to { stroke-dashoffset: -22; } }
.ti-flow { animation: ti-flow 1.4s linear infinite; }
@keyframes ti-pulse { 50% { opacity: 0.4; } }
.ti-slot { animation: ti-pulse 2.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .ti-flow, .ti-slot { animation: none; }
}
`;

function Person({ cx, cy }: { cx: number; cy: number }) {
  return (
    <g>
      <circle cx={cx} cy={cy} r="28" className="fill-surface stroke-line" strokeWidth="1" />
      <circle cx={cx} cy={cy - 6} r="9" className="fill-muted" />
      <path d={`M${cx - 16} ${cy + 18}a16 13 0 0 1 32 0`} className="fill-muted" />
      <circle cx={cx + 21} cy={cy + 20} r="5" className="fill-green stroke-surface" strokeWidth="2" />
    </g>
  );
}

/** Two connected teammates and an empty dashed slot waiting for a third. Decorative. */
export function TeamInvite({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 300 200" className={className} aria-hidden="true" focusable="false">
      <style>{css}</style>
      {/* Solid connection between the two teammates */}
      <line x1="98" y1="100" x2="152" y2="100" className="stroke-line" strokeWidth="2" strokeLinecap="round" />
      <Person cx={70} cy={100} />
      <Person cx={180} cy={100} />
      {/* Dashed connection to the empty slot */}
      <line
        x1="208"
        y1="100"
        x2="224"
        y2="100"
        className="stroke-line ti-flow"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray="4 6"
      />
      <g className="ti-slot">
        <circle cx="252" cy="100" r="26" fill="none" className="stroke-line" strokeWidth="1.5" strokeDasharray="5 5" />
        <path d="M252 90v20M242 100h20" className="stroke-muted" strokeWidth="2" strokeLinecap="round" />
      </g>
    </svg>
  );
}
