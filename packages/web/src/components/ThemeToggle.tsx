import { useTheme } from '../hooks/useTheme';
import { nextTheme, themeLabel } from '../lib/theme';

const GLYPH = { system: '◐', light: '☀', dark: '☾' } as const;

/** Header button cycling the theme preference: System -> Light -> Dark. */
export function ThemeToggle() {
  const { pref, resolved, setPref } = useTheme();
  const next = nextTheme(pref);
  return (
    <button
      type="button"
      onClick={() => setPref(next)}
      aria-label={`Theme: ${themeLabel(pref)}`}
      title={`Theme: ${themeLabel(pref)}${pref === 'system' ? ` (${resolved})` : ''}. Click for ${themeLabel(next)}.`}
      className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
    >
      <span aria-hidden="true">{GLYPH[pref]}</span>
      <span className="hidden sm:inline">{themeLabel(pref)}</span>
    </button>
  );
}
