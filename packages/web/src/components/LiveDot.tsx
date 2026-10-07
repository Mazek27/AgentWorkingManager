export function LiveDot({ live }: { live: boolean }) {
  if (!live) {
    return (
      <span
        className="inline-block size-2 rounded-full bg-slate-300 dark:bg-zinc-600"
        title="Idle"
      />
    );
  }
  return (
    <span className="relative inline-flex size-2" title="Live">
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-75" />
      <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
    </span>
  );
}
