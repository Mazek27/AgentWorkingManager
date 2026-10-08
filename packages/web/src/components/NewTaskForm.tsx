import { useState } from 'react';
import type { FormEvent } from 'react';
import { useCreateTask, useMilestones, useTasks, useTemplates } from '../api/queries';
import { splitLines } from '../lib/format';
import { btn, btnPrimary, input, label, mutedText } from '../lib/ui';

/** The "New task" form (title, description, template, milestone, subtasks, blocked by); shown in a Modal. */
export function NewTaskForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const create = useCreateTask(projectId);
  const tasks = useTasks(projectId);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [subtasks, setSubtasks] = useState('');
  const [blockedBy, setBlockedBy] = useState<string[]>([]);
  const templates = useTemplates(projectId);
  const [templateName, setTemplateName] = useState('');
  const milestones = useMilestones(projectId);
  const [milestoneId, setMilestoneId] = useState('');
  const template = (templates.data ?? []).find((t) => t.name === templateName) ?? null;
  const openTasks = (tasks.data ?? []).filter((t) => t.status !== 'done');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    if (!t) return;
    const lines = splitLines(subtasks);
    create.mutate(
      {
        title: t,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(lines.length > 0 ? { subtasks: lines } : {}),
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        ...(template ? { template: template.name } : {}),
        ...(milestoneId ? { milestoneId } : {}),
      },
      { onSuccess: onDone },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <label className={label} htmlFor="t-title">
          Title
        </label>
        <input
          id="t-title"
          className={input}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          autoFocus
          required
          maxLength={300}
        />
      </div>
      <div>
        <label className={label} htmlFor="t-desc">
          Description
        </label>
        <textarea
          id="t-desc"
          className={input}
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      {templates.data && templates.data.length > 0 && (
        <div>
          <label className={label} htmlFor="t-template">
            Template
          </label>
          <select
            id="t-template"
            className={input}
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
          >
            <option value="">None</option>
            {templates.data.map((t) => (
              <option key={t.id} value={t.name}>
                {t.name} ({t.subtasks.length} step{t.subtasks.length === 1 ? '' : 's'})
              </option>
            ))}
          </select>
        </div>
      )}
      {milestones.data && milestones.data.length > 0 && (
        <div>
          <label className={label} htmlFor="t-milestone">
            Milestone
          </label>
          <select id="t-milestone" className={input} value={milestoneId} onChange={(e) => setMilestoneId(e.target.value)}>
            <option value="">None</option>
            {milestones.data.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div>
        <label className={label} htmlFor="t-sub">
          Subtasks (one per line)
        </label>
        <textarea
          id="t-sub"
          className={input}
          rows={4}
          value={subtasks}
          onChange={(e) => setSubtasks(e.target.value)}
        />
        {template && (
          <div className={`mt-1 text-xs ${mutedText}`}>
            <p>
              + {template.subtasks.length} template step{template.subtasks.length === 1 ? '' : 's'} after these:
            </p>
            <ol className="ml-4 list-decimal">
              {template.subtasks.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
          </div>
        )}
      </div>
      {openTasks.length > 0 && (
        <div>
          <label className={label} htmlFor="t-deps">
            Blocked by (optional; Ctrl/Cmd-click to select several)
          </label>
          <select
            id="t-deps"
            multiple
            className={input}
            size={Math.min(5, openTasks.length)}
            value={blockedBy}
            onChange={(e) => setBlockedBy(Array.from(e.target.selectedOptions, (o) => o.value))}
          >
            {openTasks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
        </div>
      )}
      {create.error && <p className="text-sm text-red-600 dark:text-red-400">{create.error.message}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={btn} onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className={btnPrimary} disabled={create.isPending || !title.trim()}>
          {create.isPending ? 'Creating...' : 'Create task'}
        </button>
      </div>
    </form>
  );
}
