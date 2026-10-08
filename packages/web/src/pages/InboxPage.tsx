import { EmptyState } from '../components/EmptyState';

/** `/inbox` placeholder (the two-pane question inbox lands with UI-A T12). */
export function InboxPage() {
  return (
    <div className="flex flex-col gap-5">
      <h1 className="text-2xl font-bold tracking-[-0.01em]">Inbox</h1>
      <EmptyState
        title="Nothing here yet"
        description="Questions from agents will be answered here. Until then, answer them on the project board or the task page."
      />
    </div>
  );
}
