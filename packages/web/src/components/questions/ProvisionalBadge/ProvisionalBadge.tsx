import { Badge } from '@/components/ui/Badge';

/** State chip of a question answered with the recommended option while the owner was away. */
export function ProvisionalBadge({ className }: { className?: string }) {
  return (
    <Badge tone="amber" semantic dot="amber" className={className}>
      provisional decision
    </Badge>
  );
}
