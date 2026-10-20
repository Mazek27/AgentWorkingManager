import { describe, expect, it } from 'vitest';
import { MobileTopBar } from '@/components/shell/MobileTopBar';
import { renderStatic } from '@/test/renderStatic';
import { useShellOverlays } from './useShellOverlays';

/** Wires the overlays the way AppShell does: the top bar's menu button reflects the sheet state. */
function Probe({ nav, palette }: { nav: boolean; palette: boolean }) {
  const o = useShellOverlays({ nav, palette });
  return (
    <>
      <MobileTopBar inboxCount={0} open={o.nav.open} onToggle={o.nav.toggle} />
      <output data-palette={String(o.palette.dialogProps.open)} data-sheet={String(o.nav.dialogProps.open)} />
    </>
  );
}

describe('useShellOverlays', () => {
  it('keeps the navigation sheet open while the palette is closed', () => {
    const html = renderStatic(<Probe nav palette={false} />);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-sheet="true"');
    expect(html).toContain('data-palette="false"');
  });

  it('closes the navigation sheet while the command palette is open', () => {
    const html = renderStatic(<Probe nav palette />);
    expect(html).toContain('aria-label="Open navigation"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-sheet="false"');
    expect(html).toContain('data-palette="true"');
  });
});
