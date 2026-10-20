import type { Project } from '@awm/shared';
import { FormField } from '@/components/common/FormField';
import { SectionCard } from '@/components/common/SectionCard';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { useEditorPrefs } from '@/hooks/useEditorPrefs';
import type { EditorId } from '@/lib/links/editor';
import { CUSTOM_PLACEHOLDERS, EDITOR_PRESETS, fileLink, MAX_TEMPLATE_LENGTH, presetOf } from '@/lib/links/editor';

const OPTIONS = EDITOR_PRESETS.map((p) => ({ value: p.id, label: p.label }));

/** The file the preview row links. */
const EXAMPLE_FILE = 'README.md';

/**
 * Editor settings: which program the linked files of tasks open in (VS Code, JetBrains Toolbox, the repository
 * on the web, a custom URL template, ...). A per-browser preference (localStorage) that applies to all projects
 * and is saved on every change; the preview row shows the link `README.md` gets in this project.
 */
export function EditorSection({ project }: { project: Project }) {
  const [prefs, setPrefs] = useEditorPrefs();
  const preset = presetOf(prefs.editor);
  const link = fileLink(EXAMPLE_FILE, project, prefs);

  return (
    <SectionCard
      id="editor"
      title="Editor"
      intro="Where the files linked to tasks open. Saved in this browser; applies to all projects. Commits always link to the repository."
    >
      <div className="flex flex-col gap-3.5">
        <FormField id="ed-editor" label="Open files in" labelVariant="strong" hint={preset.hint}>
          <Select
            id="ed-editor"
            value={prefs.editor}
            onValueChange={(editor: EditorId) => setPrefs({ ...prefs, editor })}
            options={OPTIONS}
          />
        </FormField>
        {preset.spec.kind === 'custom' && (
          <FormField
            id="ed-template"
            label="URL template"
            labelVariant="strong"
            hint={
              <>
                Placeholders:{' '}
                {CUSTOM_PLACEHOLDERS.map((p, i) => (
                  <span key={p.name}>
                    {i > 0 && '; '}
                    <code className="font-mono">{p.name}</code> {p.text}
                  </span>
                ))}
                . Values are URI-encoded per path segment; javascript:, data: and vbscript: links are ignored.
              </>
            }
          >
            <Input
              id="ed-template"
              mono
              value={prefs.customTemplate}
              maxLength={MAX_TEMPLATE_LENGTH}
              placeholder="myeditor://open?file={path}"
              onChange={(e) => setPrefs({ ...prefs, customTemplate: e.target.value })}
            />
          </FormField>
        )}
        <div className="flex flex-col gap-1">
          <span className="text-xs font-semibold">Preview ({EXAMPLE_FILE} in this project)</span>
          {link.href ? (
            <code data-testid="editor-preview" className="break-all rounded-ctl bg-bg px-2.5 py-1.5 font-mono text-xs">
              {link.href}
            </code>
          ) : (
            <p data-testid="editor-preview" className="rounded-ctl bg-bg px-2.5 py-1.5 text-xs text-muted">
              plain text: {link.reason}
            </p>
          )}
        </div>
      </div>
    </SectionCard>
  );
}
