import type { TaskDetail } from '@/api/queries/taskDetail';
import { QuestionCard } from '@/components/questions/QuestionCard';
import { TaskSection } from '@/components/task/TaskSection';

/** Open questions and provisional decisions as purple cards, oldest first so they read in the order they were asked. */
export function TaskQuestions({ task, focus }: { task: TaskDetail; focus: boolean }) {
  const open = task.questions.filter((q) => q.status === 'open' || q.provisional === 'pending').reverse();
  if (open.length === 0) return null;
  const subtaskTitle = (id: string | null) => (id ? task.subtasks.find((s) => s.id === id)?.title : undefined);
  return (
    <TaskSection headingId="task-questions-heading" title="Questions">
      {open.map((q, i) => (
        <QuestionCard key={q.id} question={q} subtaskTitle={subtaskTitle(q.subtaskId)} autoFocus={focus && i === 0} />
      ))}
    </TaskSection>
  );
}
