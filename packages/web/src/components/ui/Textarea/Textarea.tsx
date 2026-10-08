import type { ComponentProps } from 'react';
import { inputVariants, type InputVariantProps } from '@/components/ui/Input';

export interface TextareaProps extends ComponentProps<'textarea'>, InputVariantProps {}

/** Multi-line text field with the `Input` look (same variants). */
export function Textarea({ mono, size, inline, className, ...props }: TextareaProps) {
  return <textarea className={inputVariants({ mono, size, inline, className })} {...props} />;
}
