import type { TaskTemplate } from '@awm/shared';
import { countLabel } from '@/lib/format';
import { TemplateStepItems } from './TemplateStepItems';

/** What a template adds to the New task form: its description, labels, acceptance criteria and steps. */
export function TemplatePreview({ template }: { template: TaskTemplate }) {
  return (
    <div className="-mt-1 space-y-1 break-words text-xs text-muted" data-testid="template-preview">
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
      {template.params && template.params.length > 0 && (
        <p>
          Parameters:{' '}
          {template.params.map((p, i) => (
            <span key={p.name}>
              {i > 0 && ', '}
              <code>{`{{${p.name}}}`}</code>
            </span>
          ))}
        </p>
      )}
      <p>
        Adds {countLabel(template.subtasks.length + (template.verification?.length ?? 0), 'template step')} after your
        subtasks:
      </p>
      <ol className="ml-4 list-decimal">
        <TemplateStepItems template={template} />
        {template.verification?.map((v, i) => (
          <li key={`v${i}`}>Verify: {v}</li>
        ))}
      </ol>
    </div>
  );
}
