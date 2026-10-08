import { useTheme } from '../hooks/useTheme';
import { nextTheme, themeLabel } from '../lib/theme';
import { btnIcon } from '../lib/ui';

const GLYPH = { system: '◐', light: '☀', dark: '☾' } as const;

/** Sidebar icon button cycling the theme preference: System -> Light -> Dark. */
export function ThemeToggle() {
  const { pref, resolved, setPref } = useTheme();
  const next = nextTheme(pref);
  return (
    <button
      type="button"
      onClick={() => setPref(next)}
      aria-label={`Theme: ${themeLabel(pref)}`}
      title={`Theme: ${themeLabel(pref)}${pref === 'system' ? ` (${resolved})` : ''}. Click for ${themeLabel(next)}.`}
      className={`${btnIcon} text-sm`}
    >
      <span aria-hidden="true">{GLYPH[pref]}</span>
    </button>
  );
}
