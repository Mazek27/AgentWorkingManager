import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import type { NotifySupport } from '@/lib/inbox/notify';

/**
 * State of this browser's desktop notifications: enabled (green State chip), off (neutral State chip: granted but
 * switched off, or permission not asked yet), blocked by the browser (red Alert chip) or not supported (neutral,
 * no notifications API or an insecure origin).
 */
export function BrowserStateChip({ support, enabled }: { support: NotifySupport; enabled: boolean }) {
  if (support === 'denied') {
    return (
      <Badge tone="red" semantic icon={<WarningIcon />}>
        blocked by browser
      </Badge>
    );
  }
  if (support === 'unsupported' || support === 'insecure') {
    return (
      <Badge tone="neutral" semantic dot="neutral">
        not supported
      </Badge>
    );
  }
  if (support === 'granted' && enabled) {
    return (
      <Badge tone="green" semantic dot="green">
        enabled
      </Badge>
    );
  }
  return (
    <Badge tone="neutral" semantic dot="neutral">
      off
    </Badge>
  );
}
