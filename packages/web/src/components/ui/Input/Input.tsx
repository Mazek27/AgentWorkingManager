import type { ComponentProps } from 'react';
import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/** Text field look (`lib/ui.ts` `input`), shared by `Input`, `Textarea` and the `input` Select trigger. */
const inputCva = cva(
  'block w-full rounded-ctl border border-line-input bg-surface px-2.5 py-2 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent',
  {
    variants: {
      /** Paths, URLs, SHAs (`inputMono`). */
      mono: { true: 'font-mono text-xs', false: '' },
      size: {
        default: '',
        /**
         * Filter bars (`padding 7px 10px; 13px`). The line height is text-sm's ratio (18.57px at 13px): the 13px
         * fields kept it before the primitives, and `text-[13px]` alone would drop it with `text-sm`.
         */
        sm: 'py-[7px] text-[13px] leading-[calc(1.25/0.875)]',
        /** Inline row editors. */
        xs: 'py-1 text-xs',
      },
      /** Natural width instead of `w-full` (dates, short fields next to a label). */
      inline: { true: 'w-auto', false: '' },
    },
    defaultVariants: { mono: false, size: 'default', inline: false },
  },
);

export type InputSize = 'default' | 'sm' | 'xs';

export interface InputVariantProps {
  mono?: boolean;
  size?: InputSize;
  inline?: boolean;
}

export function inputVariants(opts: InputVariantProps & { className?: string } = {}): string {
  return cn(inputCva({ mono: opts.mono, size: opts.size, inline: opts.inline }), opts.className);
}

export interface InputProps extends Omit<ComponentProps<'input'>, 'size'>, InputVariantProps {
  /** The native `size` attribute (characters), since `size` is the variant. */
  htmlSize?: number;
}

export function Input({ mono, size, inline, htmlSize, className, ...props }: InputProps) {
  return <input size={htmlSize} className={inputVariants({ mono, size, inline, className })} {...props} />;
}
