import type { ComponentProps } from 'react';
import { cva } from 'class-variance-authority';
import { Label as LabelPrimitive } from 'radix-ui';
import { cn } from '@/lib/utils';

const labelCva = cva('', {
  variants: {
    variant: {
      /** `lib/ui.ts` `label`: 12px / 500 muted, above the control. */
      default: 'mb-1 block text-xs font-medium text-muted',
      /** Field label of GeneralSection / MessagesPanel / QuestionDetail: 12px / 600 body colour. */
      strong: 'text-xs font-semibold text-fg-body',
      /** Label beside a control (checkbox, select) in a row. */
      inline: 'flex items-center gap-1.5 text-[13px] text-muted',
    },
  },
  defaultVariants: { variant: 'default' },
});

export type LabelVariant = 'default' | 'strong' | 'inline';

export function labelVariants(opts: { variant?: LabelVariant; className?: string } = {}): string {
  return cn(labelCva({ variant: opts.variant }), opts.className);
}

export interface LabelProps extends ComponentProps<typeof LabelPrimitive.Root> {
  variant?: LabelVariant;
}

export function Label({ variant, className, ...props }: LabelProps) {
  return <LabelPrimitive.Root className={labelVariants({ variant, className })} {...props} />;
}
