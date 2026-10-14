import { formatEstimate, type TaskTemplate } from '@awm/shared';
import { useTemplates } from '@/api/queries';
import { countLabel } from '@/lib/format';
import { PRIORITY_STYLE } from '@/lib/tasks/priority';
import { EntityListSection } from '@/components/common/EntityListSection';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { ModelChip } from '@/components/common/ModelChip';
import { Tip } from '@/components/ui/Tooltip';
import { TemplateForm } from '@/components/settings/TemplateForm';

/**
 * The row's summary: `N steps`, then the pre-filled fields when set, e.g. `2 steps · 3 criteria · P1 · M`.
 */
function templateSummary(t: TaskTemplate): string {
  const parts = [countLabel(t.subtasks.length, 'step')];
  if (t.criteria.length > 0) parts.push(countLabel(t.criteria.length, 'criterion', 'criteria'));
  if (t.priority) parts.push(PRIORITY_STYLE[t.priority].short);
  if (t.estimate != null) parts.push(formatEstimate(t.estimate));
  return parts.join(' · ');
}

/**
 * "Task templates" section of the Settings tab: `name · N steps` rows (click = edit) and "New template"; the
 * create / edit / delete form (`TemplateForm`, 409 on a taken name shown inline) opens in a dialog. Updates live
 * via `template.changed`.
 */
export function TemplatesSection({ projectId }: { projectId: string }) {
  const templates = useTemplates(projectId);
  return (
    <EntityListSection<TaskTemplate>
      id="templates"
      title="Task templates"
      intro="Standard step lists. A template also pre-fills the task description, acceptance criteria, priority and estimate. A task created with a template gets your own subtasks first, then the template's steps; agents pass template to create_task."
      newLabel="New template"
      query={templates}
      emptyText="No templates yet."
      renderList={(items, edit) => (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {items.map((t) => (
            <li key={t.id}>
              <Tip content="Edit template">
                <button
                  type="button"
                  className="flex w-full flex-col items-start gap-1 px-3.5 py-2.5 text-left transition-colors hover:bg-bg sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                  onClick={() => edit(t)}
                >
                  <span className="min-w-0 max-w-full">
                    <span className="font-semibold">{t.name}</span>
                    {t.description && <span className="block truncate text-xs text-muted">{t.description}</span>}
                    {(t.steps ?? []).some((s) => s.estimate != null || s.model != null) && (
                      <span className="mt-1 flex flex-col gap-0.5 text-xs text-muted">
                        {t.steps.map((s, i) => (
                          <span key={i} className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="min-w-0 truncate">{s.title}</span>
                            {s.model != null && <ModelChip model={s.model} />}
                            <EstimateChip estimate={s.estimate} actualMinutes={null} />
                          </span>
                        ))}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-muted">{templateSummary(t)}</span>
                </button>
              </Tip>
            </li>
          ))}
        </ul>
      )}
      dialog={{
        title: (target) => (target === 'new' ? 'New template' : 'Edit template'),
        render: (template, done) => <TemplateForm projectId={projectId} template={template} onDone={done} />,
      }}
    />
  );
}
