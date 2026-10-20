import { useCallback, useMemo } from 'react';
import { type Disclosure, useDisclosure } from '@/hooks/useDisclosure';

/**
 * The two overlays of the AppShell: the mobile navigation sheet and the command palette. Opening the palette
 * closes the sheet (the palette's search button sits inside it on narrow screens), and while the palette is open
 * the sheet reports closed, so it never stays open behind the palette.
 */
export function useShellOverlays(initial: { nav?: boolean; palette?: boolean } = {}): {
  nav: Disclosure;
  palette: Disclosure;
} {
  const navState = useDisclosure(initial.nav ?? false);
  const paletteState = useDisclosure(initial.palette ?? false);
  const { setOpen: setNavOpen } = navState;
  const { setOpen: setPaletteOpen } = paletteState;

  const setPalette = useCallback(
    (open: boolean) => {
      if (open) setNavOpen(false);
      setPaletteOpen(open);
    },
    [setNavOpen, setPaletteOpen],
  );

  const nav = useMemo<Disclosure>(() => {
    const open = navState.open && !paletteState.open;
    return { ...navState, open, dialogProps: { open, onOpenChange: navState.setOpen } };
  }, [navState, paletteState.open]);
  const palette = useMemo<Disclosure>(
    () => ({
      ...paletteState,
      onOpen: () => setPalette(true),
      toggle: () => setPalette(!paletteState.open),
      setOpen: setPalette,
      dialogProps: { open: paletteState.open, onOpenChange: setPalette },
    }),
    [paletteState, setPalette],
  );
  return { nav, palette };
}
