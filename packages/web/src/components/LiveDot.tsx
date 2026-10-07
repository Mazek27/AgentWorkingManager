import type { AgentState } from '../lib/format';

/** Agent status dot: pulsing green = live, grey = idle, hollow rose ring = marked stale by the server. */
export function LiveDot({ state, title }: { state: AgentState; title?: string }) {
  if (state === 'stale') {
    return (
      <span
        className="inline-block size-2 rounded-full ring-2 ring-inset ring-rose-500 dark:ring-rose-400"
        title={title ?? 'Stale'}
      />
    );
  }
  if (state === 'idle') {
    return (
      <span
        className="inline-block size-2 rounded-full bg-slate-300 dark:bg-zinc-600"
        title={title ?? 'Idle'}
      />
    );
  }
  return (
    <span className="relative inline-flex size-2" title={title ?? 'Live'}>
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-75" />
      <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
    </span>
  );
}
