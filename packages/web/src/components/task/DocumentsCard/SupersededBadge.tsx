import { Badge } from '@/components/ui/Badge';

/** Muted Meta chip of a document (or a version of one) that a newer upload replaced: nobody has to act on it. */
export function SupersededBadge({ tip }: { tip?: string }) {
  return (
    <Badge tone="neutral" className="text-muted" tip={tip}>
      superseded
    </Badge>
  );
}
