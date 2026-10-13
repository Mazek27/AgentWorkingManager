import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { shortId } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The short task key (`AWM-12`) as a monospace muted chip; the short nanoid when the server sent no key (older server,
 * or a task without a project key). With `copy`, a small always-visible button copies it (never inside a link).
 */
export function TaskKey({
  task,
  copy = false,
  className,
}: {
  task: { key?: string | null; id: string };
  copy?: boolean;
  className?: string;
}) {
  const text = task.key ?? shortId(task.id);
  const { copied, copy: doCopy } = useCopyFeedback();
  const chip = (
    <span data-task-key className={cn('shrink-0 font-mono text-xs text-muted', className)}>
      {text}
    </span>
  );
  if (!copy) return chip;
  const label = copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy key';
  return (
    <span className="inline-flex items-center gap-0.5">
      {chip}
      <Tip content={label} keepOpenOnClick>
        <button
          type="button"
          aria-label={`Copy key ${text}`}
          onClick={() => doCopy(text)}
          className={cn(
            'inline-flex size-5 items-center justify-center rounded-sm text-muted hover:text-green focus-visible:text-green focus-visible:outline-none',
            copied === 'ok' && 'text-green',
            copied === 'failed' && 'text-red-text',
          )}
        >
          <Icon name={copied === 'ok' ? 'check' : 'copy'} className="size-3" />
        </button>
      </Tip>
      <span aria-live="polite" className="sr-only">
        {copied === 'ok' ? 'Key copied' : copied === 'failed' ? 'Copy failed' : ''}
      </span>
    </span>
  );
}
