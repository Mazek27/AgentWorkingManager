import { Sheet, SheetContent } from '@/components/ui/Sheet';
import { Sidebar, type SidebarProps } from '@/components/shell/Sidebar';

/**
 * The navigation below `md`: the Sidebar in a left `Sheet`. Radix closes it on Esc and on the overlay;
 * the AppShell closes it on navigation (`onOpenChange(false)` through `onNavigate`).
 */
export function MobileNavSheet({
  open,
  onOpenChange,
  ...sidebar
}: { open: boolean; onOpenChange: (open: boolean) => void } & Omit<SidebarProps, 'onNavigate' | 'label'>) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        id="mobile-nav"
        side="left"
        title="Navigation"
        className="md:hidden"
        // Radix focuses the first non-link control (the theme button), which would open its tooltip and make
        // the first Esc close only that: focus the sheet itself instead.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus();
        }}
      >
        <Sidebar {...sidebar} label="Main (menu)" onNavigate={() => onOpenChange(false)} />
      </SheetContent>
    </Sheet>
  );
}
