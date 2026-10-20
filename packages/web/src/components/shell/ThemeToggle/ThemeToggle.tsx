import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { useTheme } from '@/hooks/useTheme';
import { nextTheme, themeLabel } from '@/lib/browser/theme';

const GLYPH = { system: '◐', light: '☀', dark: '☾' } as const;

/** Sidebar icon button cycling the theme preference: System -> Light -> Dark. */
export function ThemeToggle() {
  const { pref, resolved, setPref } = useTheme();
  const next = nextTheme(pref);
  return (
    <Tip
      content={`Theme: ${themeLabel(pref)}${pref === 'system' ? ` (${resolved})` : ''}. Click for ${themeLabel(next)}.`}
    >
      <Button
        variant="icon"
        onClick={() => setPref(next)}
        aria-label={`Theme: ${themeLabel(pref)}`}
        className="text-sm"
      >
        <span aria-hidden="true">{GLYPH[pref]}</span>
      </Button>
    </Tip>
  );
}
