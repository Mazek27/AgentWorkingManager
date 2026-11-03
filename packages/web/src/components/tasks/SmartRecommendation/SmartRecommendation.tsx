import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import type { Recommendation, Recommendations, RelationChoice } from '@/lib/recommend/recommend';
import { cn } from '@/lib/utils';

/** The relation the form will create once the task exists (the new task has no id yet). */
export interface PendingRelation {
  taskId: string;
  kind: RelationChoice;
}

/** Three confidence bars; `signal` of them are filled. */
export function SignalBars({ signal }: { signal: number }) {
  return (
    <span role="img" aria-label={`Confidence ${signal} of 3`} className="inline-flex items-end gap-0.5">
      {[1, 2, 3].map((n) => (
        <span
          key={n}
          className={cn('w-1 rounded-sm', n <= signal ? 'bg-accent' : 'bg-line-input')}
          style={{ height: 4 + n * 3 }}
        />
      ))}
    </span>
  );
}

export interface SmartRecommendationProps {
  recommendations: Recommendations | null;
  relation: PendingRelation | null;
  onRelation: (relation: PendingRelation | null) => void;
  /** Milestone / labels of the task were copied into the form. */
  prefilled: boolean;
  onPrefill: (rec: Recommendation) => void;
  onUndoPrefill: () => void;
}

/**
 * Collapsible card of the New task form: the most similar open task with confidence bars, an alternatives menu and the
 * actions "This is a duplicate" / "Relate" / "Use milestone and labels", each undoable. Renders nothing without hits.
 * The relations are only recorded here; the form creates them after the task is created (Undo = forget the choice).
 */
export function SmartRecommendation({
  recommendations,
  relation,
  onRelation,
  prefilled,
  onPrefill,
  onUndoPrefill,
}: SmartRecommendationProps) {
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  if (!recommendations) return null;
  const all = [recommendations.top, ...recommendations.alternatives];
  const rec = all.find((r) => r.taskId === pickedId) ?? recommendations.top;
  const others = all.filter((r) => r.taskId !== rec.taskId);
  const mine = relation?.taskId === rec.taskId ? relation : null;
  const canPrefill = rec.milestoneId !== null || rec.labelIds.length > 0;
  return (
    <Collapsible
      defaultOpen
      className="rounded-ctl border border-line bg-surface p-3"
      data-testid="smart-recommendation"
    >
      <div className="flex items-center justify-between gap-2">
        <CollapsibleTrigger>Similar task found</CollapsibleTrigger>
        <SignalBars signal={rec.signal} />
      </div>
      <CollapsibleContent className="mt-2 space-y-2">
        <p className="text-sm text-fg">
          {rec.key && <span className="mr-1 font-mono text-xs text-muted">{rec.key}</span>}
          {rec.label}
        </p>
        <p className="text-xs text-muted">
          {rec.reason}, {rec.status.replace('_', ' ')}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {mine ? (
            <>
              <span className="text-xs text-fg-body" role="status">
                {mine.kind === 'duplicates' ? 'Will be marked as a duplicate' : 'Will be related'}
              </span>
              <Button variant="link" onClick={() => onRelation(null)}>
                Undo
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => onRelation({ taskId: rec.taskId, kind: 'duplicates' })}>
                This is a duplicate
              </Button>
              <Button onClick={() => onRelation({ taskId: rec.taskId, kind: 'relates' })}>Relate</Button>
            </>
          )}
          {prefilled ? (
            <Button variant="link" onClick={onUndoPrefill}>
              Undo milestone / labels
            </Button>
          ) : (
            canPrefill && <Button onClick={() => onPrefill(rec)}>Use that task&apos;s milestone / labels</Button>
          )}
          {others.length > 0 && (
            <Popover open={menuOpen} onOpenChange={setMenuOpen}>
              <PopoverTrigger asChild>
                <Button variant="link" aria-haspopup="menu">
                  Other matches ({others.length})
                </Button>
              </PopoverTrigger>
              <PopoverContent>
                <ul role="menu" className="min-w-56 space-y-0.5">
                  {others.map((o) => (
                    <li key={o.taskId} role="none">
                      <button
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center justify-between gap-3 rounded-ctl px-2 py-1.5 text-left text-sm hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        onClick={() => {
                          setPickedId(o.taskId);
                          setMenuOpen(false);
                        }}
                      >
                        <span className="truncate">{o.label}</span>
                        <SignalBars signal={o.signal} />
                      </button>
                    </li>
                  ))}
                </ul>
              </PopoverContent>
            </Popover>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
