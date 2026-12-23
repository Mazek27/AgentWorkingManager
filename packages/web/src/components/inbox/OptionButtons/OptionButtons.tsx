import { Badge } from '@/components/ui/Badge';

/**
 * The suggested answers of a question as full-width option buttons: a click picks one (again to unpick). The picked option has `aria-pressed="true"` and a 2px purple border. `readOnly`
 * (Answered tab) keeps the chosen option marked and disables the buttons.
 */
export function OptionButtons({
  options,
  recommended,
  selected,
  onSelect,
  readOnly = false,
}: {
  options: readonly string[];
  selected: string | null;
  /** The option the agent advises; marked "recommended". */
  recommended?: string | null;
  onSelect: (option: string | null) => void;
  readOnly?: boolean;
}) {
  return (
    <div role="group" aria-label="Options" className="flex flex-col gap-2">
      {options.map((o) => {
        const active = o === selected;
        return (
          <button
            key={o}
            type="button"
            aria-pressed={active}
            disabled={readOnly}
            className={`flex min-h-11 items-center gap-3 rounded-board border bg-surface px-3.5 py-3 text-left text-fg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default ${
              active ? 'border-purple ring-1 ring-inset ring-purple' : 'border-line-input enabled:hover:bg-bg'
            }`}
            onClick={() => onSelect(active ? null : o)}
          >
            <span className="min-w-0 break-words">{o}</span>
            {o === recommended && <Badge className="ml-auto">recommended</Badge>}
          </button>
        );
      })}
    </div>
  );
}
