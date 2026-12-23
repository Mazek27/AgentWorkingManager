import type { TipsItem } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { TipsItemRow } from '@/components/tips/TipsReportCard';
import { SegmentedControl } from '@/components/ui/SegmentedControl';

const PERIODS = [
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: '90', label: '90 days' },
] as const;

export type FrictionDays = (typeof PERIODS)[number]['id'];

/** The retro friction lines of a period, grouped by similarity, with how many handoffs named each and their tasks. */
export function FrictionCard({
  projectId,
  items,
  days,
  onDaysChange,
}: {
  projectId: string;
  /** Undefined while loading. */
  items: readonly TipsItem[] | undefined;
  days: FrictionDays;
  onDaysChange: (days: FrictionDays) => void;
}) {
  return (
    <SectionCard
      id="friction"
      title="Friction"
      intro="What slowed agents down, from the handoff retros. Similar lines are grouped."
      action={<SegmentedControl aria-label="Period" options={PERIODS} value={days} onChange={onDaysChange} />}
    >
      {items === undefined ? (
        <p className="text-sm text-muted">Loading...</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">No friction lines in this period.</p>
      ) : (
        <ul className="divide-y divide-line">
          {items.map((item) => (
            <TipsItemRow key={item.label} item={item} fallbackProjectId={projectId} projectNames={new Map()} />
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
