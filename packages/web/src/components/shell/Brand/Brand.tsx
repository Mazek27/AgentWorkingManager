/** Brand row: 26px ink square with "A" + the product name. */
export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <span
        aria-hidden="true"
        className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-primary-btn text-xs font-bold text-primary-btn-fg"
      >
        A
      </span>
      <span className="truncate font-semibold">{compact ? 'AWM' : 'Agent Working Manager'}</span>
    </span>
  );
}
