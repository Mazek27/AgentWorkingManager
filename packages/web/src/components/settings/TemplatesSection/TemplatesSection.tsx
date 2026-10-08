import { useState } from 'react';
import type { TaskTemplate } from '@awm/shared';
import { useTemplates } from '@/api/queries';
import { btn, mutedText } from '@/lib/ui';
import { Loading } from '@/components/common/Loading';
import { Modal } from '@/components/ui/Modal';
import { SettingsSection } from '@/components/common/SectionCard';
import { TemplateForm } from '@/components/settings/TemplateForm';

/** `null` = list, `'new'` = create form, otherwise the template being edited (both in a modal). */
type Editing = null | 'new' | TaskTemplate;

/**
 * "Task templates" section of the Settings tab: `name · N steps` rows (click = edit) and "New template"; the
 * create / edit / delete form (`TemplateForm`, 409 on a taken name shown inline) opens in a modal. Updates live
 * via `template.changed`.
 */
export function TemplatesSection({ projectId }: { projectId: string }) {
  const templates = useTemplates(projectId);
  const [editing, setEditing] = useState<Editing>(null);

  return (
    <SettingsSection
      id="templates"
      title="Task templates"
      action={
        <button type="button" className={btn} onClick={() => setEditing('new')}>
          New template
        </button>
      }
      intro="Standard step lists. A task created with a template gets your own subtasks first, then the template's steps; agents pass template to create_task."
    >
      {templates.isPending && <Loading />}
      {templates.error && (
        <p role="alert" className="text-sm text-red-text">
          {templates.error.message}
        </p>
      )}
      {templates.data && templates.data.length === 0 && <p className={`text-sm ${mutedText}`}>No templates yet.</p>}
      {templates.data && templates.data.length > 0 && (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {templates.data.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-bg"
                onClick={() => setEditing(t)}
                title="Edit template"
              >
                <span className="min-w-0">
                  <span className="font-semibold">{t.name}</span>
                  {t.description && <span className={`block truncate text-xs ${mutedText}`}>{t.description}</span>}
                </span>
                <span className={`shrink-0 ${mutedText}`}>
                  {t.subtasks.length} step{t.subtasks.length === 1 ? '' : 's'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Modal open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'New template' : 'Edit template'}>
        {editing !== null && (
          <TemplateForm
            key={editing === 'new' ? 'new' : editing.id}
            projectId={projectId}
            template={editing === 'new' ? null : editing}
            onDone={() => setEditing(null)}
          />
        )}
      </Modal>
    </SettingsSection>
  );
}
