import type { Question } from '@awm/shared';
import type { QuestionActions } from '@/components/questions/useQuestionActions';
import { Checkbox } from '@/components/ui/Checkbox';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { localDate } from '@/lib/projects/grants';

/**
 * "Always allow <topic> until <date>" under an answer form: when ticked, sending the answer also creates a standing
 * grant for the question's topic. Renders nothing for a question without a topic.
 */
export function GrantOption({ question, actions }: { question: Question; actions: QuestionActions }) {
  if (!question.topic) return null;
  const id = `question-${question.id}-grant`;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <Checkbox id={id} checked={actions.always} onCheckedChange={(v) => actions.setAlways(v === true)} />
        <Label htmlFor={id}>Always allow {question.topic}</Label>
        <Label htmlFor={`${id}-until`}>until</Label>
        <Input
          id={`${id}-until`}
          type="date"
          size="xs"
          inline
          min={localDate(Date.now())}
          value={actions.until}
          aria-invalid={actions.grantInvalid || undefined}
          onChange={(e) => actions.setUntil(e.target.value)}
        />
      </div>
      {actions.grantInvalid && (
        <p role="alert" className="text-xs text-red-text">
          Pick today or a later date, or untick to send the answer only.
        </p>
      )}
    </div>
  );
}
