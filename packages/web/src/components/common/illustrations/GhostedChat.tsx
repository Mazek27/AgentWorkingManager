/*
 * Copyright (c) 2026 Florian Höller (adfects). MIT License.
 * Adapted from affectUI, https://github.com/flohoeller/affectui (GhostedChat, ghosted-chat.tsx).
 */

const css = `
@keyframes gc-glow { 50% { opacity: 0.9; } }
.gc-glow { animation: gc-glow 2.8s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .gc-glow { animation: none; }
}
`;

/** Three unanswered outgoing messages; the last one is marked Read. Decorative. */
export function GhostedChat({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 300 200" className={className} aria-hidden="true" focusable="false">
      <style>{css}</style>
      {/* Outgoing messages, right-aligned, none answered */}
      <rect x="150" y="26" width="130" height="26" rx="13" className="fill-chip" />
      <rect x="168" y="36" width="90" height="6" rx="3" className="fill-muted" />
      <rect x="110" y="62" width="170" height="26" rx="13" className="fill-chip" />
      <rect x="128" y="72" width="120" height="6" rx="3" className="fill-muted" />
      {/* Last message: read, no reply, with a soft glow */}
      <ellipse cx="246" cy="111" rx="34" ry="20" className="fill-accent/10 gc-glow" />
      <rect x="112" y="98" width="168" height="26" rx="13" className="fill-accent-bg stroke-accent" strokeWidth="1" />
      <rect x="130" y="108" width="110" height="6" rx="3" className="fill-accent" />
      <text x="278" y="140" textAnchor="end" className="fill-muted" fontSize="10">
        Read
      </text>
      {/* Where a reply would appear */}
      <rect
        x="20"
        y="150"
        width="104"
        height="26"
        rx="13"
        fill="none"
        className="stroke-line"
        strokeWidth="1"
        strokeDasharray="4 4"
      />
      <circle cx="46" cy="163" r="2.5" className="fill-line" />
      <circle cx="60" cy="163" r="2.5" className="fill-line" />
      <circle cx="74" cy="163" r="2.5" className="fill-line" />
    </svg>
  );
}
