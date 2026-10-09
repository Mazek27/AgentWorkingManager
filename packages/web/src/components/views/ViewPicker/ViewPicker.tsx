import { useNavigate } from 'react-router';
import { useViews } from '@/api/queries';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { viewHref } from '@/lib/views';
import { ViewPickerBody } from './ViewPickerBody';

/** The `v` picker: a dialog listing the project's saved views; picking one navigates to its URL. */
export function ViewPicker({
  projectId,
  open,
  onOpenChange,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const views = useViews(projectId);
  const navigate = useNavigate();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Saved views">
        <ViewPickerBody
          views={views.data ?? []}
          onPick={(view) => {
            onOpenChange(false);
            navigate(viewHref(projectId, view));
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
