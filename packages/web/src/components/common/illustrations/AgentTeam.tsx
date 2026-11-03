/*
 * Copyright (c) 2026 Florian Höller (adfects). MIT License.
 * Adapted from affectUI, https://github.com/flohoeller/affectui (AgentTeam, agent-team.tsx).
 */

const css = `
@keyframes at-flow { to { stroke-dashoffset: -26; } }
.at-flow { animation: at-flow 1.6s linear infinite; }
@keyframes at-blink { 50% { opacity: 0.35; } }
.at-dot { animation: at-blink 2.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .at-flow, .at-dot { animation: none; }
}
`;

const agents = [
  { x: 60, role: 'Outreach' },
  { x: 150, role: 'Research' },
  { x: 240, role: 'Follow-up' },
];

/** A prompt splits into three agents, each with its role. Decorative; the parent names the content. */
export function AgentTeam({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 300 200" className={className} aria-hidden="true" focusable="false">
      <style>{css}</style>
      {/* Prompt pill */}
      <rect x="60" y="14" width="180" height="36" rx="18" className="fill-surface stroke-line" strokeWidth="1" />
      <rect x="78" y="27" width="100" height="8" rx="4" className="fill-line" />
      <circle cx="222" cy="32" r="12" className="fill-accent" />
      <path
        d="M222 37V28M218 32l4-4 4 4"
        fill="none"
        className="stroke-surface"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Branches */}
      <g fill="none" className="stroke-line" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="5 6">
        <path className="at-flow" d="M150 50C150 80 60 70 60 110" />
        <path className="at-flow" d="M150 50V110" />
        <path className="at-flow" d="M150 50C150 80 240 70 240 110" />
      </g>
      {agents.map((a, i) => (
        <g key={a.role}>
          <circle cx={a.x} cy="128" r="18" className="fill-surface stroke-line" strokeWidth="1" />
          <circle cx={a.x} cy="122" r="5" className="fill-muted" />
          <path d={`M${a.x - 9} 138a9 7 0 0 1 18 0`} className="fill-muted" />
          <circle
            cx={a.x + 13}
            cy="136"
            r="4.5"
            className="fill-green stroke-surface at-dot"
            strokeWidth="1.5"
            style={{ animationDelay: `${i * 0.8}s` }}
          />
          <rect
            x={a.x - 38}
            y="156"
            width="76"
            height="22"
            rx="11"
            className="fill-surface stroke-line"
            strokeWidth="1"
          />
          <rect x={a.x - 24} y="165" width="48" height="5" rx="2.5" className="fill-muted" />
        </g>
      ))}
    </svg>
  );
}
