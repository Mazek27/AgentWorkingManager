import type { TaskTemplate } from '@awm/shared';
import { countLabel } from '@/lib/format';
import { TemplateStepItems } from './TemplateStepItems';

/** What a template adds to the New task form: its description, labels, acceptance criteria and steps. */
export function TemplatePreview({ template }: { template: TaskTemplate }) {
  return (
    <div className="-mt-1 space-y-1 text-xs text-muted" data-testid="template-preview">
      {template.description && <p>{template.description}</p>}
      {template.labels && template.labels.length > 0 && <p>Adds labels: {template.labels.join(', ')}</p>}
      {template.criteria && template.criteria.length > 0 && (
        <div>
          <p>Adds {countLabel(template.criteria.length, 'acceptance criterion', 'acceptance criteria')}:</p>
          <ul className="ml-4 list-disc">
            {template.criteria.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      <p>Adds {countLabel(template.subtasks.length, 'template step')} after your subtasks:</p>
      <ol className="ml-4 list-decimal">
        <TemplateStepItems template={template} />
      </ol>
    </div>
  );
}
