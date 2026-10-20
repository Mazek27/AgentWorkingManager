import { FormField } from '@/components/common/FormField';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select, type SelectOption } from '@/components/ui/Select';

export type IssueStateFilter = 'open' | 'closed' | 'all';

const STATE_OPTIONS: ReadonlyArray<SelectOption<IssueStateFilter>> = [
  { value: 'open', label: 'Open' },
  { value: 'closed', label: 'Closed' },
  { value: 'all', label: 'All' },
];

/** State / labels filters of the issue picker and Refresh. */
export function IssueFilters({
  state,
  onStateChange,
  labels,
  onLabelsChange,
  fetching,
  onRefresh,
}: {
  state: IssueStateFilter;
  onStateChange: (state: IssueStateFilter) => void;
  labels: string;
  onLabelsChange: (labels: string) => void;
  fetching: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      {/* `w-full` as before: the old `w-auto` override never won (WCR-5); the field sizes to its content. */}
      <FormField id="github-state" label="State">
        <Select id="github-state" value={state} onValueChange={onStateChange} options={STATE_OPTIONS} />
      </FormField>
      <FormField id="github-labels" label="Labels (comma-separated, all must match)" className="min-w-[10rem] flex-1">
        <Input
          id="github-labels"
          value={labels}
          placeholder="bug, p1"
          onChange={(e) => onLabelsChange(e.target.value)}
        />
      </FormField>
      <Button disabled={fetching} onClick={onRefresh}>
        {fetching ? 'Loading...' : 'Refresh'}
      </Button>
    </div>
  );
}
