import { Button, type ButtonProps } from '@/components/ui/Button';
import { cn } from '@/lib/utils';

/** The compact bordered button of the history (`subtle`, dimmed while disabled). */
export function SmallButton({ className, ...props }: Omit<ButtonProps, 'variant' | 'size'>) {
  return <Button variant="subtle" className={cn('disabled:cursor-not-allowed disabled:opacity-50', className)} {...props} />;
}
