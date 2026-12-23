import { Navigate, useLocation } from 'react-router';
import { useWebhooks } from '@/api/queries';
import { LazyMount } from '@/components/common/LazyMount';
import { AccessSection } from '@/components/settings/AccessSection';
import { AgentCleanupSection } from '@/components/settings/AgentCleanupSection';
import { AppTypesSection } from '@/components/settings/AppTypesSection';
import { AutoResumeSection } from '@/components/settings/AutoResumeSection';
import { BoardReviewSection } from '@/components/settings/BoardReviewSection';
import { CountersSection } from '@/components/settings/CountersSection';
import { CriteriaGateSection } from '@/components/settings/CriteriaGateSection';
import { DangerSection } from '@/components/settings/DangerSection';
import { DataSection } from '@/components/settings/DataSection';
import { DigestSection } from '@/components/settings/DigestSection';
import { DodSection } from '@/components/settings/DodSection';
import { EditorSection } from '@/components/settings/EditorSection';
import { FieldsSection } from '@/components/settings/FieldsSection';
import { GatesSection } from '@/components/settings/GatesSection';
import { GeneralSection } from '@/components/settings/GeneralSection';
import { GithubSection } from '@/components/settings/GithubSection';
import { LabelsSection } from '@/components/settings/LabelsSection';
import { NotificationsSection } from '@/components/settings/NotificationsSection';
import { PrMergeSection } from '@/components/settings/PrMergeSection';
import { ReviewSection } from '@/components/settings/ReviewSection';
import { SchedulesSection } from '@/components/settings/SchedulesSection';
import { activeSettingsSection, SettingsNav } from '@/components/settings/SettingsNav';
import { TemplatesSection } from '@/components/settings/TemplatesSection';
import { ToolTraceSection } from '@/components/settings/ToolTraceSection';
import { WebhooksSection } from '@/components/settings/WebhooksSection';
import { ProjectSetupCardById } from '@/components/setup/ProjectSetupCard';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { hashTarget, useScrollToHash } from '@/hooks/useScrollToHash';
import { legacySettingsRedirect } from '@/lib/nav/nav';
import { disabledCount } from '@/lib/projects/webhooks';

/**
 * `/projects/:id/settings` (docs/plans/ui-redesign-a.md section 3.9): anchor nav + the General, Access, Editor, Definition of
 * Done, Review gate, Gates, Agents, Templates, Labels, Counters, Recurring tasks, Webhooks, Notifications, Project digest, Board review, GitHub and "Data" (export, import, trash) sections. `#<section>` (also from the
 * retired /webhooks route) scrolls to the section; the old
 * `#milestones` anchor redirects to the Milestones tab.
 */
export function SettingsPage() {
  const { project } = useProjectLayout();
  const { hash } = useLocation();
  // Shared with WebhooksSection (same query key): only the red "N disabled" nav suffix is derived here.
  const webhooks = useWebhooks(project.id);

  // Sections with their own queries mount when scrolled near (LazyMount); the one a hash names mounts at once.
  const target = hashTarget(hash);
  // Every section exists at first render, so the hash can be honoured at once (and on every hash change).
  useScrollToHash();

  const legacy = legacySettingsRedirect(project.id, hash);
  if (legacy) return <Navigate to={legacy} replace />;

  return (
    <div className="flex flex-wrap items-start gap-7">
      <SettingsNav active={activeSettingsSection(hash)} disabledWebhooks={disabledCount(webhooks.data)} />
      <div className="flex min-w-0 max-w-[860px] flex-1 flex-col gap-4 max-lg:basis-full">
        <ProjectSetupCardById projectId={project.id} compact />
        <GeneralSection key={`general-${project.id}`} project={project} />
        <AccessSection project={project} />
        <EditorSection project={project} />
        <DodSection project={project} />
        <ReviewSection project={project} />
        <CriteriaGateSection project={project} />
        <GatesSection key={`gates-${project.id}`} project={project} />
        <AgentCleanupSection key={`cleanup-${project.id}`} project={project} />
        <AutoResumeSection key={`auto-resume-${project.id}`} project={project} />
        <ToolTraceSection project={project} />
        <LazyMount id="templates" force={target === 'templates'}>
          <TemplatesSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="labels" force={target === 'labels'}>
          <LabelsSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="app-types" force={target === 'app-types'}>
          <AppTypesSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="counters" force={target === 'counters'}>
          <CountersSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="fields" force={target === 'fields'}>
          <FieldsSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="schedules" force={target === 'schedules'}>
          <SchedulesSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="webhooks" force={target === 'webhooks'}>
          <WebhooksSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="notifications" force={target === 'notifications'}>
          <NotificationsSection projectId={project.id} />
        </LazyMount>
        <LazyMount id="digest" force={target === 'digest'}>
          <DigestSection project={project} />
        </LazyMount>
        <LazyMount id="board-review" force={target === 'board-review'}>
          <BoardReviewSection project={project} />
        </LazyMount>
        <LazyMount id="github" force={target === 'github'}>
          <GithubSection project={project} />
        </LazyMount>
        <LazyMount id="pull-requests" force={target === 'pull-requests'}>
          <PrMergeSection project={project} />
        </LazyMount>
        <LazyMount id="data" force={target === 'data' || target === 'export' || target === 'import-remote'}>
          <DataSection project={project} />
        </LazyMount>
        <LazyMount id="danger">
          <DangerSection project={project} />
        </LazyMount>
      </div>
    </div>
  );
}
