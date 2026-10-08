import type { TaskDetail } from '@awm/shared';
import { QuestionCard } from '@/components/questions/QuestionCard';

/** Open questions as purple cards, oldest first so they read in the order they were asked. */
export function TaskQuestions({ task, focus }: { task: TaskDetail; focus: boolean }) {
  const open = task.questions.filter((q) => q.status === 'open').reverse();
  if (open.length === 0) return null;
  const subtaskTitle = (id: string | null) => (id ? task.subtasks.find((s) => s.id === id)?.title : undefined);
  return (
    <div className="flex flex-col gap-3">
      {open.map((q, i) => (
        <QuestionCard key={q.id} question={q} subtaskTitle={subtaskTitle(q.subtaskId)} autoFocus={focus && i === 0} />
      ))}
    </div>
  );
}
