import type { Status } from '@awm/shared';
import { statusClasses, statusLabel } from '../lib/format';

export function StatusBadge({ status }: { status: Status }) {
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${statusClasses(status)}`}
    >
      {statusLabel(status)}
    </span>
  );
}
