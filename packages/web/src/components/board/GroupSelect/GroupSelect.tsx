import { BOARD_GROUPS, type BoardGroup } from '@awm/shared';
import { Select } from '@/components/ui/Select';

const OPTIONS = BOARD_GROUPS.map((g) => ({ value: g, label: `Group: ${g}` }));

/** The Board's "Group: …" menu: lays the kanban out as swimlane rows (`?group=`, CONTRACT "Board swimlanes"). */
export function GroupSelect({ value, onChange }: { value: BoardGroup; onChange: (group: BoardGroup) => void }) {
  return <Select aria-label="Group" variant="button" value={value} onValueChange={onChange} options={OPTIONS} />;
}
