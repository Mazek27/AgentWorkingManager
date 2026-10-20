import type { ComponentProps, ReactNode } from 'react';
import { ModelMeter } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { isSubtaskModel } from '@/lib/tasks/models';
import { cn } from '@/lib/utils';

/**
 * Model chip (Data family): mono + ring in the model tone with the tier meter in the icon slot, weight 500.
 * An unknown model string renders as a plain neutral data chip (no meter). Extra span props (`aria-label`, ...) go to the Badge.
 */
export function ModelChip({
  model,
  count,
  tip,
  className,
  ...rest
}: { model: string /** Renders `sonnet ×4`. */; count?: number; tip?: ReactNode; className?: string } & Omit<
  ComponentProps<'span'>,
  'title' | 'className' | 'children'
>) {
  const label = count == null ? model : `${model} ×${count}`;
  if (isSubtaskModel(model)) {
    return (
      <Badge
        mono
        ring
        tone={model}
        icon={<ModelMeter model={model} />}
        tip={tip}
        className={cn('font-medium', className)}
        {...rest}
      >
        {label}
      </Badge>
    );
  }
  return (
    <Badge mono ring tone="neutral" tip={tip} className={className} {...rest}>
      {label}
    </Badge>
  );
}
