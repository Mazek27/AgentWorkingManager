import { AGENT_STALE_AFTER_MS, DEFAULT_ARCHIVE_AFTER_DAYS } from '@awm/shared';
import type { Db } from '../db/index.js';
import { healTaskKeys } from '../db/task-keys.js';
import type { EventBus } from '../events.js';
import { createGitHubClient, type GitHubClient } from '../github/client.js';
import { createRateLimitPause, type RateLimitPause } from '../github/rate-limit.js';
import { createAccessService } from './access.js';
import { createActivityService } from './activity.js';
import { type AgentAuthConfig, createAgentAuthService } from './agent-auth.js';
import { createAgentCostService } from './agent-cost.js';
import { type AgentsConfig, createAgentsService } from './agents.js';
import { createAppTypesService } from './app-types.js';
import { createAutoResumeService } from './auto-resume.js';
import { createBranchCheckService } from './branch-check.js';
import { createChangelogService } from './changelog.js';
import { createChecksService } from './checks.js';
import { createCommentsService } from './comments.js';
import { type CommitMetaConfig, createCommitMetaService } from './commit-meta.js';
import { createContext } from './context.js';
import { type CountersConfig, createCountersService } from './counters.js';
import { createCriteriaService } from './criteria.js';
import { createDecisionsService } from './decisions.js';
import { createDevicesService } from './devices.js';
import { createDigestService, type DigestConfig } from './digest.js';
import { createDocumentsService } from './documents.js';
import { createDueNotificationsService, type DueNotificationsConfig } from './due-notifications.js';
import { createEmbeddingsService, type EmbeddingsServiceDeps } from './embeddings.js';
import type { EmbedConfig } from './embeddings-client.js';
import { createFieldsService } from './fields.js';
import { createGatesService } from './gates.js';
import { createGithubService } from './github.js';
import { createHandoffFeedbackService } from './handoff-feedback.js';
import { createInvitesService } from './invites.js';
import { createLabelsService } from './labels.js';
import { createLeasesService, type LeasesConfig } from './leases.js';
import { createMailService, type MailServiceConfig } from './mail.js';
import { mailChannelAdapter } from './mail-channel.js';
import { createMessagesService } from './messages.js';
import { createMetricsService } from './metrics.js';
import { createMilestonesService } from './milestones.js';
import { createNoteEntriesService } from './note-entries.js';
import { createNoteVersionsService } from './note-versions.js';
import { createNotificationsService } from './notifications.js';
import { createOverviewService } from './overview.js';
import { createPathReservationsService } from './path-reservations.js';
import { createPrKeySyncService } from './pr-key-sync.js';
import { createPrStatusService, type PrStatusConfig } from './pr-status.js';
import { createProjectExportService } from './project-export.js';
import { createProjectImportService, type RemoteImportConfig } from './project-import.js';
import { createProjectsService } from './projects.js';
import { createPushService } from './push.js';
import { createQuestionsService } from './questions.js';
import { createReactionsService } from './reactions.js';
import { createRelationsService } from './relations.js';
import { createReviewService, type ReviewConfig } from './review.js';
import { createSchedulesService, type SchedulesConfig } from './schedules.js';
import { createSearchService } from './search.js';
import { createServerSettingsService } from './server-settings.js';
import { createSprintsService, type SprintsConfig } from './sprints.js';
import { createSubtasksService } from './subtasks.js';
import { createTasksService } from './tasks.js';
import { createTemplatesService } from './templates.js';
import { createTimeTravelService } from './time-travel.js';
import { createTimelineService } from './timeline.js';
import { createTipsService, type TipsConfig } from './tips.js';
import { createToolCallsService } from './tool-calls.js';
import { createTraceService } from './trace.js';
import { createTrashService } from './trash.js';
import { createUsersService } from './users.js';
import { createViewsService } from './views.js';
import { createWatchersService } from './watchers.js';
import { createWebhooksService, type WebhooksConfig, webhookChannelAdapter } from './webhooks.js';
import { createWorkersService } from './workers.js';

export type { AccessKind, AccessService, Principal, VisibleProjects } from './access.js';
export type { ActivityService, RecordActivityInput } from './activity.js';
export type { AgentAuthConfig, AgentAuthService, AgentAuthWhere } from './agent-auth.js';
export type { AgentCostService } from './agent-cost.js';
export type {
  AgentStaleHook,
  AgentsConfig,
  AgentsService,
  CleanupSweepResult,
  RegisterResult,
  SweepResult,
} from './agents.js';
export type { AppTypesService } from './app-types.js';
export type { AutoResumeRunResult, AutoResumeService } from './auto-resume.js';
export type { ChangelogOptions, ChangelogService } from './changelog.js';
export type { ChecksService, ReportCheckResult } from './checks.js';
export type { CommentsService } from './comments.js';
export type { CommitMetaConfig, CommitMetaPollResult, CommitMetaService } from './commit-meta.js';
export type { Actor } from './context.js';
export { isAgentActor } from './context.js';
export type { CountersConfig, CountersService } from './counters.js';
export type { CriteriaService } from './criteria.js';
export type { DecisionsService } from './decisions.js';
export type {
  CreatedDeviceRequest,
  DeviceRequestListener,
  DevicesService,
  ForwardAuthInput,
  ForwardAuthResult,
  PolledDeviceRequest,
} from './devices.js';
export type { DigestConfig, DigestRunResult, DigestService } from './digest.js';
export type { DocumentsService } from './documents.js';
export type { DueNotificationsConfig, DueNotificationsService } from './due-notifications.js';
export type { EmbeddingsService, EmbeddingsServiceDeps, EmbeddingsStatus } from './embeddings.js';
export type { FieldsService } from './fields.js';
export type { GithubService } from './github.js';
export type { HandoffFeedbackService } from './handoff-feedback.js';
export type { InviteDelivery, InvitesService, IssuedInvite } from './invites.js';
export type { LabelsService } from './labels.js';
export type { AcquireOptions, LeaseSweepResult, LeasesConfig, LeasesService } from './leases.js';
export type { MailAttemptResult, MailJob, MailJobRow, MailService, MailServiceConfig } from './mail.js';
export { IMMEDIATE_MAIL_KINDS, mailChannelAdapter } from './mail-channel.js';
export type { MessagesService, ReadMessagesResult } from './messages.js';
export type { MetricsOptions, MetricsService } from './metrics.js';
export type { MilestonesService } from './milestones.js';
export type { NoteEntriesService } from './note-entries.js';
export type { NoteTarget, NoteVersionsService } from './note-versions.js';
export type {
  FeedQuery,
  NotificationChannelAdapter,
  NotificationEvent,
  NotificationReason,
  NotificationRouter,
  NotificationsService,
  Recipient,
} from './notifications.js';
export type { OverviewService } from './overview.js';
export type { PathReservationsService } from './path-reservations.js';
export type { PrKeySyncService, SyncAllResult, SyncProjectOptions } from './pr-key-sync.js';
export type { PrPollResult, PrStatusConfig, PrStatusService } from './pr-status.js';
export type { ProjectExportService } from './project-export.js';
export type { ProjectImportService } from './project-import.js';
export type { ProjectsService, ProjectWithTaskCounts } from './projects.js';
export { protocolNotice, registerAgentResult } from './protocol.js';
export type { PushService, PushTarget } from './push.js';
export type { CancelReason, QuestionsService, WaitResult } from './questions.js';
export type { RelationsService } from './relations.js';
export type { RequestUser } from './request-user.js';
export { currentUser, runAsUser } from './request-user.js';
export type { ReviewConfig, ReviewRunResult, ReviewService } from './review.js';
export type { RunDueResult, ScheduleRunFailure, SchedulesConfig, SchedulesService } from './schedules.js';
export type { EmbedQuery, SearchService, SearchServiceDeps } from './search.js';
export type { ServerSettingsService } from './server-settings.js';
export type { SprintsConfig, SprintsService, SprintVelocity, SprintVelocityPoint } from './sprints.js';
export { daysLeftUtc } from './sprints.js';
export type { SubtasksService } from './subtasks.js';
export type { TasksService } from './tasks.js';
export type { TemplatesService } from './templates.js';
export type { BoardState, RestoreOptions, TimeTravelService } from './time-travel.js';
export type { TimelineService, TimelineWindow } from './timeline.js';
export type { TipsConfig, TipsService } from './tips.js';
export type { ToolCallsService } from './tool-calls.js';
export type { TraceService } from './trace.js';
export type { PurgeOptions, PurgeProjectResult, PurgeResult, TrashService } from './trash.js';
export type { IssuedToken, UsersService } from './users.js';
export type { ViewsService } from './views.js';
export type { WatchersService } from './watchers.js';
export type { AttemptResult, DeliveryJob, WebhooksConfig, WebhooksService } from './webhooks.js';
export type { WorkersService } from './workers.js';

export type ServicesConfig = AgentsConfig & {
  /** Agent identity verification (CONTRACT "Agent credentials"; default mode `off`, `awm serve` reads `AWM_AGENT_AUTH`). */
  agentAuth?: AgentAuthConfig;
  /** Outgoing webhooks (policy, links); the object is read on every call, so `startServer` can fill it later. */
  webhooks?: WebhooksConfig;
  /** GitHub REST client (default: `createGitHubClient()`, token from env / `gh auth token`, resolved lazily). */
  github?: GitHubClient;
  /** Shared GitHub rate-limit pause (default: a new one; tests inject or clear it). */
  githubRateLimit?: RateLimitPause;
  /** Recurring tasks (clock injectable for tests). */
  schedules?: SchedulesConfig;
  /** Project digest (clock injectable for tests). */
  digest?: DigestConfig;
  /** Default archive threshold in days (env / CLI); a stored setting overrides it. */
  archiveAfterDays?: number;
  /** Daily Features tips (clock injectable for tests). */
  tips?: TipsConfig;
  /** Board review (clock injectable for tests). */
  review?: ReviewConfig;
  /** Sprints (clock injectable for tests). */
  sprints?: SprintsConfig;
  /** Devices and forward-auth (clock injectable for tests). */
  devices?: { now?: () => number };
  /** Invite links (clock injectable for tests). */
  invites?: { now?: () => number; publicUrl?: () => string | null | undefined };
  /**
   * Email outbox (clock injectable for tests). `enabled` = SMTP is configured (`startServer`: `AWM_SMTP_URL` set):
   * only then the router's `email` channel adapter is registered and the digest queues mails (CONTRACT "Email").
   */
  mail?: MailServiceConfig & { enabled?: boolean };
  /** Linked PR status poller (clock, log sink). */
  prStatus?: PrStatusConfig;
  commitMeta?: CommitMetaConfig;
  /** Due-soon / overdue scanner (clock injectable for tests). */
  dueNotifications?: DueNotificationsConfig;
  /** Embeddings (CONTRACT "Search"): config (default from env `AWM_EMBED*`), client and clock injectable for tests. */
  embeddings?: { config?: EmbedConfig } & EmbeddingsServiceDeps;
  /** Project leases (clock and long-poll interval injectable for tests). */
  leases?: LeasesConfig;
  /** Number reservations (clock injectable for tests). */
  counters?: CountersConfig;
  /** Remote import (CONTRACT "Export and import"): fetch / DNS / timeout / size cap (`importBodyMax(limits)`). */
  remoteImport?: RemoteImportConfig;
};

export function createServices(db: Db, bus: EventBus, config: ServicesConfig = {}) {
  // Keys / numbers for rows an older server wrote during a blue/green overlap (CONTRACT "Task keys"); no-op otherwise.
  healTaskKeys(db.$client);
  const ctx = createContext(db, bus);
  const activity = createActivityService(ctx);
  const users = createUsersService(ctx);
  const access = createAccessService(ctx, { activity });
  const mail = createMailService(ctx, config.mail);
  const mailEnabled = config.mail?.enabled === true;
  const invites = createInvitesService(ctx, { users, access, activity, mail }, { ...config.invites, mailEnabled });
  const devices = createDevicesService(ctx, config.devices);
  const projects = createProjectsService(ctx, { activity, access });
  const views = createViewsService(ctx, { activity, projects });
  const serverSettings = createServerSettingsService(ctx, {
    staleAfterMs: typeof config.staleAfterMs === 'number' ? config.staleAfterMs : AGENT_STALE_AFTER_MS,
    archiveAfterDays: config.archiveAfterDays ?? DEFAULT_ARCHIVE_AFTER_DAYS,
  });
  const agents = createAgentsService(
    ctx,
    { activity, projects },
    { ...config, staleAfterMs: serverSettings.staleAfterMs },
  );
  const agentAuth = createAgentAuthService({ agents }, config.agentAuth);
  const questions = createQuestionsService(ctx, { activity, agents, projects, users });
  const labels = createLabelsService(ctx, { activity, agents, projects });
  const appTypes = createAppTypesService(ctx, { activity, agents, projects });
  const fields = createFieldsService(ctx, { activity, agents, projects });
  // Registers the lease hook with agents.onStale (the stale sweep abandons a stale worker's open runs).
  const workers = createWorkersService(ctx, { activity, agents, projects, labels });
  // Project leases (CONTRACT "Project leases"); registers an agents.onStale hook releasing a stale agent's leases.
  const leases = createLeasesService(ctx, { activity, agents }, config.leases);
  const counters = createCountersService(ctx, { activity }, config.counters);
  const templates = createTemplatesService(ctx, { activity, agents, projects, labels, appTypes });
  const milestones = createMilestonesService(ctx, { activity, agents, projects, appTypes });
  const decisions = createDecisionsService(ctx, { activity, agents, projects });
  const noteVersions = createNoteVersionsService(ctx);
  const noteEntries = createNoteEntriesService(ctx);
  const pathReservations = createPathReservationsService(ctx, { activity, noteEntries });
  const handoffFeedback = createHandoffFeedbackService(ctx);
  const documents = createDocumentsService(ctx, { activity, agents });
  const reactions = createReactionsService(ctx, { activity, agents });
  const messages = createMessagesService(ctx, { activity, agents, projects, reactions });
  const comments = createCommentsService(ctx, { activity, agents, messages, access, reactions });
  const tasks = createTasksService(ctx, {
    activity,
    agents,
    projects,
    questions,
    templates,
    milestones,
    labels,
    appTypes,
    fields,
    noteVersions,
    noteEntries,
    comments,
    documents,
    messages,
    counters,
    pathReservations,
  });
  const gates = createGatesService(ctx, { activity, agents, noteEntries });
  const checks = createChecksService(ctx, { activity, agents, projects });
  const autoResume = createAutoResumeService(ctx, { activity, noteEntries, tasks });
  const tips = createTipsService(ctx, { projects }, config.tips);
  const toolCalls = createToolCallsService(ctx, { agents, projects });
  // Built after tasks: completing a sprint carries its open tasks over through the tasks service.
  const sprints = createSprintsService(
    ctx,
    { activity, agents, projects, moveTasks: (ids, sprintId, actor) => tasks.moveTasks(ids, sprintId, actor) },
    config.sprints,
  );
  const relations = createRelationsService(ctx, { activity, agents, tasks, projects });
  const subtasks = createSubtasksService(ctx, { activity, agents, tasks, noteVersions });
  const criteria = createCriteriaService(ctx, { activity, agents });
  const schedules = createSchedulesService(
    ctx,
    { activity, agents, projects, tasks, templates, milestones, labels },
    config.schedules,
  );
  const overview = createOverviewService(ctx, { milestones });
  const { config: embedConfig, ...embedDeps } = config.embeddings ?? {};
  const embeddings = createEmbeddingsService(ctx, embedConfig, embedDeps);
  // Looked up per call, so tests can stub `embeddings.embedQuery`.
  const search = createSearchService(ctx, { embedQuery: (text) => embeddings.embedQuery(text) });
  const metrics = createMetricsService(ctx, { projects });
  const timeline = createTimelineService(ctx, { projects });
  const trace = createTraceService(ctx);
  const agentCost = createAgentCostService(ctx);
  const changelog = createChangelogService(ctx, { projects });
  const projectExport = createProjectExportService(ctx, { projects });
  const projectImport = createProjectImportService(
    ctx,
    { activity, agents, appTypes, comments, fields, labels, milestones, projects, relations, sprints, tasks },
    config.remoteImport,
  );
  const trash = createTrashService(ctx, { activity, projects });
  const timeTravel = createTimeTravelService(ctx, {
    activity,
    agents,
    fields,
    messages,
    projects,
    noteVersions,
    questions,
  });
  // Registers auto-watch with activity.onRecorded (before the notification router, so a new watcher is notified).
  const watchers = createWatchersService(ctx, { activity });
  // The notification router; its activity producer runs after auto-watch. Channel adapters register with it.
  const notifications = createNotificationsService(ctx, { activity, watchers, access });
  // Registers the outbox writer with activity.onRecorded.
  const webhooks = createWebhooksService(ctx, { activity, agents, projects }, config.webhooks ?? {});
  // Personal webhooks are the router's `webhook` channel.
  notifications.registerChannel(webhookChannelAdapter(webhooks));
  const review = createReviewService(ctx, { activity, projects, messages }, config.review);
  // Email outbox (CONTRACT "Email"); the dispatcher and the channel adapter exist only when SMTP is configured.
  if (mailEnabled)
    notifications.registerChannel(mailChannelAdapter(mail, { projectName: (id) => projects.get(id)?.name }));
  // After notifications and mail: the digest resolves its `projectDigest` email recipients and queues their mails.
  const digest = createDigestService(
    ctx,
    { activity, projects, changelog, webhooks, sprints, review, notifications, mail },
    { ...config.digest, mailEnabled: () => mailEnabled },
  );
  // Its rows reach the notification router and the webhook outbox through activity.onRecorded.
  const dueNotifications = createDueNotificationsService(ctx, { activity }, config.dueNotifications);
  const push = createPushService(ctx);
  const githubClient = config.github ?? createGitHubClient();
  const githubRateLimit = config.githubRateLimit ?? createRateLimitPause();
  const github = createGithubService(ctx, { activity, agents, projects, tasks }, githubClient);
  const prKeySync = createPrKeySyncService(ctx, { agents, projects, tasks }, githubClient, githubRateLimit);
  const prStatus = createPrStatusService(
    ctx,
    { activity, projects, tasks },
    githubClient,
    githubRateLimit,
    config.prStatus,
  );
  const branchCheck = createBranchCheckService({ projects }, githubClient, githubRateLimit);
  const commitMetaJob = createCommitMetaService(ctx, githubClient, githubRateLimit, config.commitMeta);
  return {
    projects,
    agents,
    agentAuth,
    tasks,
    subtasks,
    criteria,
    relations,
    questions,
    messages,
    templates,
    milestones,
    sprints,
    schedules,
    decisions,
    labels,
    appTypes,
    fields,
    workers,
    leases,
    counters,
    pathReservations,
    handoffFeedback,
    views,
    activity,
    overview,
    search,
    embeddings,
    noteVersions,
    noteEntries,
    comments,
    reactions,
    gates,
    checks,
    autoResume,
    tips,
    serverSettings,
    toolCalls,
    documents,
    metrics,
    timeline,
    trace,
    agentCost,
    changelog,
    projectExport,
    projectImport,
    digest,
    review,
    dueNotifications,
    trash,
    timeTravel,
    webhooks,
    github,
    githubRateLimit,
    prKeySync,
    prStatus,
    commitMeta: commitMetaJob,
    branchCheck,
    users,
    access,
    invites,
    devices,
    push,
    mail,
    watchers,
    notifications,
  };
}

export type Services = ReturnType<typeof createServices>;
