import { Navigate, useLocation } from 'react-router';
import { useWebhooks } from '@/api/queries';
import { useScrollToHash } from '@/hooks/useScrollToHash';
import { AccessSection } from '@/components/settings/AccessSection';
import { AgentCleanupSection } from '@/components/settings/AgentCleanupSection';
import { BoardReviewSection } from '@/components/settings/BoardReviewSection';
import { DigestSection } from '@/components/settings/DigestSection';
import { DodSection } from '@/components/settings/DodSection';
import { EditorSection } from '@/components/settings/EditorSection';
import { DataSection } from '@/components/settings/DataSection';
import { GatesSection } from '@/components/settings/GatesSection';
import { GeneralSection } from '@/components/settings/GeneralSection';
import { GithubSection } from '@/components/settings/GithubSection';
import { FieldsSection } from '@/components/settings/FieldsSection';
import { ProjectKeyForm } from '@/components/settings/ProjectKeyForm';
import { LabelsSection } from '@/components/settings/LabelsSection';
import { NotificationsSection } from '@/components/settings/NotificationsSection';
import { PrMergeSection } from '@/components/settings/PrMergeSection';
import { SchedulesSection } from '@/components/settings/SchedulesSection';
import { ReviewSection } from '@/components/settings/ReviewSection';
import { CriteriaGateSection } from '@/components/settings/CriteriaGateSection';
import { SettingsNav, activeSettingsSection } from '@/components/settings/SettingsNav';
import { TemplatesSection } from '@/components/settings/TemplatesSection';
import { WebhooksSection } from '@/components/settings/WebhooksSection';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { legacySettingsRedirect } from '@/lib/nav/nav';
import { disabledCount } from '@/lib/projects/webhooks';

/**
 * `/projects/:id/settings` (docs/plans/ui-redesign-a.md section 3.9): anchor nav + the General, Access, Editor, Definition of
 * Done, Review gate, Gates, Agents, Templates, Labels, Recurring tasks, Webhooks, Notifications, Project digest, Board review, GitHub and "Data" (export, import, trash) sections. `#<section>` (also from the
 * retired /webhooks route) scrolls to the section; the old
 * `#milestones` anchor redirects to the Milestones tab.
 */
export function SettingsPage() {
  const { project } = useProjectLayout();
  const { hash } = useLocation();
  // Shared with WebhooksSection (same query key): only the red "N disabled" nav suffix is derived here.
  const webhooks = useWebhooks(project.id);

  // Every section exists at first render, so the hash can be honoured at once (and on every hash change).
  useScrollToHash();

  const legacy = legacySettingsRedirect(project.id, hash);
  if (legacy) return <Navigate to={legacy} replace />;

  return (
    <div className="flex flex-wrap items-start gap-8">
      <SettingsNav active={activeSettingsSection(hash)} disabledWebhooks={disabledCount(webhooks.data)} />
      <div className="flex min-w-0 max-w-[860px] flex-[999_1_520px] flex-col gap-5">
        <GeneralSection key={project.id} project={project} />
        <ProjectKeyForm key={`${project.id}:${project.key ?? ''}`} project={project} />
        <AccessSection project={project} />
        <EditorSection project={project} />
        <DodSection project={project} />
        <ReviewSection project={project} />
        <CriteriaGateSection project={project} />
        <GatesSection key={project.id} project={project} />
        <AgentCleanupSection key={project.id} project={project} />
        <TemplatesSection projectId={project.id} />
        <LabelsSection projectId={project.id} />
        <FieldsSection projectId={project.id} />
        <SchedulesSection projectId={project.id} />
        <WebhooksSection projectId={project.id} />
        <NotificationsSection projectId={project.id} />
        <DigestSection project={project} />
        <BoardReviewSection project={project} />
        <GithubSection project={project} />
        <PrMergeSection project={project} />
        <DataSection project={project} />
      </div>
    </div>
  );
}
