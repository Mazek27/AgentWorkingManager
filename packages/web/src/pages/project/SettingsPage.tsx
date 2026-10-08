import { useEffect } from 'react';
import { useLocation } from 'react-router';
import { DefinitionOfDoneCard } from '../../components/DefinitionOfDoneCard';
import { MarkdownText } from '../../components/MarkdownText';
import { RepoUrlEditor } from '../../components/RepoUrlEditor';
import { useProjectLayout } from '../../components/shell/ProjectLayout';
import { card } from '../../lib/ui';
import { WebhooksPage } from '../WebhooksPage';

/**
 * `/projects/:id/settings` placeholder until UI-A T11: the project description, the repository URL editor,
 * the Definition of Done card and the webhooks page as the `#webhooks` section.
 */
export function SettingsPage() {
  const { project } = useProjectLayout();
  const { hash } = useLocation();

  // `#webhooks` arrives from the retired /webhooks route; the section exists at first render.
  useEffect(() => {
    if (!hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [hash]);

  return (
    <div className="flex max-w-[860px] flex-col gap-5">
      <section id="general" className={`${card} p-5`} aria-labelledby="settings-general">
        <h2 id="settings-general" className="text-base font-semibold">
          General
        </h2>
        {project.description && <MarkdownText source={project.description} className="mt-2 text-sm text-fg-body" />}
        <RepoUrlEditor key={project.repoUrl ?? ''} project={project} />
        {project.githubRepo && (
          <p className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-muted">
            <span className="shrink-0">GitHub:</span>
            <a
              href={`https://github.com/${project.githubRepo}`}
              target="_blank"
              rel="noopener noreferrer"
              className="truncate font-mono text-accent-text hover:underline"
            >
              {project.githubRepo}
            </a>
          </p>
        )}
      </section>
      <section id="dod" aria-label="Definition of Done">
        <DefinitionOfDoneCard project={project} />
      </section>
      <section id="webhooks" aria-label="Webhooks" className="scroll-mt-4">
        <WebhooksPage />
      </section>
    </div>
  );
}
