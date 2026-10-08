import type { TaskTemplate } from '@awm/shared';
import { useTemplates } from '@/api/queries';
import { countLabel } from '@/lib/format';
import { EntityListSection } from '@/components/common/EntityListSection';
import { Tip } from '@/components/ui/Tooltip';
import { TemplateForm } from '@/components/settings/TemplateForm';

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
      intro="Standard step lists. A task created with a template gets your own subtasks first, then the template's steps; agents pass template to create_task."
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
                  className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-bg"
                  onClick={() => edit(t)}
                >
                  <span className="min-w-0">
                    <span className="font-semibold">{t.name}</span>
                    {t.description && <span className="block truncate text-xs text-muted">{t.description}</span>}
                  </span>
                  <span className="shrink-0 text-muted">{countLabel(t.subtasks.length, 'step')}</span>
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
