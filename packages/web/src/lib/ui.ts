const btnBase =
  'inline-flex items-center justify-center gap-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50';

export const btn = `${btnBase} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800`;
export const btnPrimary = `${btnBase} bg-slate-900 text-white hover:bg-slate-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white`;
export const btnDanger = `${btnBase} border border-red-300 bg-white text-red-700 hover:bg-red-50 dark:border-red-900 dark:bg-zinc-900 dark:text-red-400 dark:hover:bg-red-950`;

export const input =
  'block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500';

export const card =
  'rounded-lg border border-slate-200 bg-white dark:border-zinc-800 dark:bg-zinc-900';

export const mutedText = 'text-slate-500 dark:text-zinc-400';
export const label = 'mb-1 block text-xs font-medium text-slate-600 dark:text-zinc-400';

/** Ring of the keyboard-selected card (j / k). */
export const selectedRing = 'ring-2 ring-blue-500 dark:ring-blue-400';
