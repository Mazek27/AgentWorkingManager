import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/Badge';
import { ModelMeter } from '@/components/common/BadgeIcons';
import { isSubtaskModel } from '@/lib/tasks/models';
import { cn } from '@/lib/utils';

/**
 * Model chip (Data family): mono + ring in the model tone with the tier meter in the icon slot, weight 500.
 * An unknown model string renders as a plain neutral data chip (no meter).
 */
export function ModelChip({ model, tip, className }: { model: string; tip?: ReactNode; className?: string }) {
  if (isSubtaskModel(model)) {
    return (
      <Badge mono ring tone={model} icon={<ModelMeter model={model} />} tip={tip} className={cn('font-medium', className)}>
        {model}
      </Badge>
    );
  }
  return (
    <Badge mono ring tone="neutral" tip={tip} className={className}>
      {model}
    </Badge>
  );
}
