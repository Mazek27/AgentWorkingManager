import type { Status } from '@awm/shared';
import { chip } from '../lib/ui';
import { statusClasses, statusLabel } from '@/lib/status';

/** Semantic status chip (weight 600): todo neutral, in progress blue, blocked amber, done green. */
export function StatusBadge({ status, className = '' }: { status: Status; className?: string }) {
  return <span className={`${chip} font-semibold ${statusClasses(status)} ${className}`}>{statusLabel(status)}</span>;
}
