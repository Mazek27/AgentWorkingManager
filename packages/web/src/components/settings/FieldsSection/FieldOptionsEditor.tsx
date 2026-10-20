import type { LabelColor } from '@awm/shared';
import { LABEL_COLORS, MAX_FIELD_OPTIONS } from '@awm/shared';
import { LabelColorPicker } from '@/components/labels/LabelColorPicker';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';

/** One option row being edited; `id` is set for an existing option (kept on save), `key` is the React key. */
export interface OptionDraft {
  key: string;
  id?: string;
  name: string;
  color: LabelColor;
}

export interface FieldOptionsEditorProps {
  options: OptionDraft[];
  onChange: (options: OptionDraft[]) => void;
  /** Tasks holding each existing option (`optionCounts`); removing one clears it there. */
  optionCounts?: Record<string, number>;
  /** Makes a fresh draft (key + the given colour). */
  makeDraft: (color: LabelColor) => OptionDraft;
}

/** The first palette colour not used by `options` (wraps around). */
export function nextOptionColor(options: readonly { color: LabelColor }[]): LabelColor {
  const used = new Set(options.map((o) => o.color));
  return LABEL_COLORS.find((c) => !used.has(c)) ?? LABEL_COLORS[options.length % LABEL_COLORS.length]!;
}

/** Option rows of a choice / multi-choice field: name, colour, move up / down, remove, and "Add option". */
export function FieldOptionsEditor({ options, onChange, optionCounts, makeDraft }: FieldOptionsEditorProps) {
  const patch = (i: number, p: Partial<OptionDraft>) => onChange(options.map((o, j) => (j === i ? { ...o, ...p } : o)));
  const move = (i: number, by: -1 | 1) => {
    const next = [...options];
    const [item] = next.splice(i, 1);
    next.splice(i + by, 0, item!);
    onChange(next);
  };
  return (
    <div role="group" aria-label="Options" className="space-y-2">
      {options.map((o, i) => {
        const cleared = o.id ? (optionCounts?.[o.id] ?? 0) : 0;
        return (
          <div key={o.key} className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label={`Option ${i + 1} name`}
                value={o.name}
                maxLength={40}
                placeholder="Option name"
                className="min-w-0 flex-1"
                onChange={(e) => patch(i, { name: e.target.value })}
              />
              <LabelColorPicker
                aria-label={`Option ${i + 1} colour`}
                value={o.color}
                onValueChange={(color) => patch(i, { color })}
              />
              <Tip content="Move up">
                <Button size="xs" aria-label={`Move option ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                  Up
                </Button>
              </Tip>
              <Tip content="Move down">
                <Button
                  size="xs"
                  aria-label={`Move option ${i + 1} down`}
                  disabled={i === options.length - 1}
                  onClick={() => move(i, 1)}
                >
                  Down
                </Button>
              </Tip>
              <Button
                size="xs"
                variant="danger"
                aria-label={`Remove option ${i + 1}`}
                disabled={options.length <= 1}
                onClick={() => onChange(options.filter((_, j) => j !== i))}
              >
                Remove
              </Button>
            </div>
            {cleared > 0 && (
              <p className="text-xs text-amber-text" role="note">
                Removing it clears it on {countLabel(cleared, 'task')}.
              </p>
            )}
          </div>
        );
      })}
      <Button
        size="xs"
        disabled={options.length >= MAX_FIELD_OPTIONS}
        onClick={() => onChange([...options, makeDraft(nextOptionColor(options))])}
      >
        Add option
      </Button>
    </div>
  );
}
