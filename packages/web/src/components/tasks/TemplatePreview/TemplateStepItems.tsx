import type { TaskTemplate } from '@awm/shared';
import { ModelChip } from '@/components/common/ModelChip';
import { EstimateChip } from '@/components/tasks/EstimateChip';

/** The `<li>`s of a template's steps in the New task form preview: title, then the model and estimate chips when set. */
export function TemplateStepItems({
  template,
}: {
  template: Pick<TaskTemplate, 'subtasks'> & Partial<Pick<TaskTemplate, 'steps'>>;
}) {
  const steps = template.steps ?? template.subtasks.map((title) => ({ title, estimate: null, model: null }));
  return (
    <>
      {steps.map((step, i) => (
        <li key={i}>
          {step.title}
          {(step.estimate != null || step.model != null) && (
            <span className="ml-1.5 inline-flex gap-1 align-middle">
              {step.model != null && <ModelChip model={step.model} />}
              <EstimateChip estimate={step.estimate} actualMinutes={null} />
            </span>
          )}
        </li>
      ))}
    </>
  );
}
