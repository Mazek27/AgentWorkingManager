import { Sidebar, type SidebarProps } from '@/components/shell/Sidebar';
import { Sheet, SheetContent } from '@/components/ui/Sheet';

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
        // Focus the panel itself, not its first control (the theme button would show a focus ring on open).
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
