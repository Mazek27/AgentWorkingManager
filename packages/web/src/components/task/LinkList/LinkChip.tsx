
const chip =
  'inline-flex max-w-full items-center gap-1 rounded border border-line bg-bg px-1.5 py-0.5 font-mono text-xs text-fg-body';
const linkText = 'min-w-0 break-all text-accent-text hover:underline';

export function LinkChip({
  text,
  title,
  href,
  onRemove,
  disabled,
}: {
  text: string;
  title: string;
  href: string | null;
  onRemove?: () => void;
  disabled?: boolean;
}) {
  return (
    <li className={chip} title={title}>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer noopener" className={linkText}>
          {text}
        </a>
      ) : (
        <span className="min-w-0 break-all">{text}</span>
      )}
      {onRemove && (
        <button
          type="button"
          className="shrink-0 rounded px-0.5 text-muted hover:bg-red-bg hover:text-red-text disabled:opacity-50"
          aria-label={`Unlink ${title}`}
          title="Unlink"
          disabled={disabled}
          onClick={onRemove}
        >
          x
        </button>
      )}
    </li>
  );
}
