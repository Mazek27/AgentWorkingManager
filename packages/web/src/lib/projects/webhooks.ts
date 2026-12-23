import type {
  CreateWebhookInput,
  DeliveryStatus,
  Status,
  UpdateWebhookInput,
  Webhook,
  WebhookEventType,
  WebhookFormat,
} from '@awm/shared';
import {
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_LIMITS,
  WEBHOOK_PRESET_EVENTS,
  WEBHOOK_PRESET_TO_STATUSES,
  WEBHOOK_SECRET_MIN,
  WEBHOOK_STATUS_EVENTS,
  webhookHeaderNameError,
} from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';
import { countLabel, timeAgo } from '@/lib/format';

export const FORMAT_LABELS: Record<WebhookFormat, string> = {
  json: 'JSON (AWM envelope)',
  slack: 'Slack incoming webhook',
  discord: 'Discord webhook',
  ntfy: 'ntfy',
};

export const FORMAT_HINTS: Record<WebhookFormat, string> = {
  json: 'POSTs the versioned JSON envelope; verify X-AWM-Signature with the secret.',
  slack: 'Paste the https://hooks.slack.com/services/... URL.',
  discord: 'Paste the https://discord.com/api/webhooks/... URL; mentions are never pinged.',
  ntfy: 'https://ntfy.sh/<topic> (or your server); add an Authorization header for protected topics.',
};

/** Group labels of the event picker, by activity type prefix (anything new lands in "Other"). */
const GROUP_OF: Record<string, string> = {
  task: 'Task',
  subtask: 'Subtask',
  note: 'Notes & links',
  links: 'Notes & links',
  pr: 'Notes & links',
  document: 'Notes & links',
  question: 'Questions',
  comment: 'Comments',
  agent: 'Agent',
  message: 'Project',
  project: 'Project',
  template: 'Project',
  decision: 'Project',
  label: 'Project',
  app_type: 'Project',
  view: 'Project',
  field: 'Project',
  user: 'Users',
  invite: 'Users',
  backup: 'System',
};
const GROUP_ORDER = [
  'Task',
  'Subtask',
  'Questions',
  'Comments',
  'Notes & links',
  'Agent',
  'Project',
  'Users',
  'System',
  'Other',
];

/** WEBHOOK_EVENT_TYPES (the shared activity enum minus webhook.*) grouped for the picker, in enum order. */
export function groupWebhookEvents(
  types: readonly WebhookEventType[] = WEBHOOK_EVENT_TYPES,
): Array<{ label: string; types: WebhookEventType[] }> {
  const groups = new Map<string, WebhookEventType[]>();
  for (const t of types) {
    const label = GROUP_OF[t.split('.')[0] ?? ''] ?? 'Other';
    groups.set(label, [...(groups.get(label) ?? []), t]);
  }
  return GROUP_ORDER.filter((l) => groups.has(l)).map((label) => ({ label, types: groups.get(label)! }));
}

/** `task.status_changed` -> `status changed` (the group already says "Task"). */
export function eventLabel(type: string): string {
  const [, rest = type] = type.split(/\.(.*)/s);
  return rest.replace(/_/g, ' ');
}

export const isStatusEvent = (t: string) => (WEBHOOK_STATUS_EVENTS as readonly string[]).includes(t);

/** Chat / push presets: status changes to done or blocked, and questions to the human. */
export function presetFor(format: WebhookFormat): { events: WebhookEventType[]; toStatuses: Status[] } | null {
  if (format === 'json') return null;
  return { events: [...WEBHOOK_PRESET_EVENTS], toStatuses: [...WEBHOOK_PRESET_TO_STATUSES] };
}

const SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Random 32-char signing secret (shown once in the form, never again). */
export function generateSecret(length = 32): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => SECRET_ALPHABET[b % SECRET_ALPHABET.length]).join('');
}

export interface HeaderRow {
  name: string;
  value: string;
}

/** Form state; write-only fields (URL on edit, secret, header values) start empty and mean "keep" until touched. */
export interface WebhookFormState {
  name: string;
  /** Required on create; on edit blank = keep the stored URL. */
  url: string;
  format: WebhookFormat;
  events: WebhookEventType[];
  /** Empty = every status. */
  toStatuses: Status[];
  secretMode: 'keep' | 'set' | 'clear';
  secret: string;
  /** keep = leave stored headers; replace = send `headers` (rows; none = clear). */
  headersMode: 'keep' | 'replace';
  headers: HeaderRow[];
  enabled: boolean;
  /** Personal webhook of the signed-in user (only their routed notifications): no events / statuses. */
  personal: boolean;
}

export function emptyForm(): WebhookFormState {
  return {
    name: '',
    url: '',
    format: 'json',
    events: [],
    toStatuses: [],
    secretMode: 'set',
    secret: '',
    headersMode: 'replace',
    headers: [],
    enabled: true,
    personal: false,
  };
}

export function formFromWebhook(w: Webhook): WebhookFormState {
  return {
    name: w.name,
    url: '',
    format: w.format,
    events: [...w.events],
    toStatuses: [...(w.toStatuses ?? [])],
    secretMode: 'keep',
    secret: '',
    headersMode: 'keep',
    headers: w.headerNames.map((name) => ({ name, value: '' })),
    enabled: w.enabled,
    personal: w.userId !== null,
  };
}

const filledRows = (rows: HeaderRow[]) => rows.filter((r) => r.name.trim() !== '' || r.value !== '');

/** Client-side checks mirroring the server schema (the server still validates); [] = ok. */
export function formProblems(s: WebhookFormState, editing: boolean): string[] {
  const problems: string[] = [];
  if (!s.name.trim()) problems.push('Name is required.');
  if (!editing && !s.url.trim()) problems.push('URL is required.');
  if (s.url.trim() && !/^https?:\/\//i.test(s.url.trim())) problems.push('URL must start with http:// or https://.');
  if (!s.personal && s.events.length === 0) problems.push('Pick at least one event.');
  if (s.secretMode === 'set' && s.secret !== '' && s.secret.length < WEBHOOK_SECRET_MIN) {
    problems.push(`The secret needs at least ${WEBHOOK_SECRET_MIN} characters.`);
  }
  if (s.headersMode === 'replace') {
    const rows = filledRows(s.headers);
    if (rows.length > WEBHOOK_LIMITS.maxHeaders) problems.push(`At most ${WEBHOOK_LIMITS.maxHeaders} headers.`);
    const seen = new Set<string>();
    for (const r of rows) {
      const name = r.name.trim();
      const err = webhookHeaderNameError(name);
      if (err) problems.push(err);
      if (seen.has(name.toLowerCase())) problems.push(`Duplicate header ${name}.`);
      seen.add(name.toLowerCase());
      if (r.value === '') problems.push(`Header ${name || '(unnamed)'} needs a value.`);
      if (/[\r\n]/.test(r.value)) problems.push(`Header ${name} must be one line.`);
    }
  }
  return problems;
}

const headerRecord = (rows: HeaderRow[]) => Object.fromEntries(filledRows(rows).map((r) => [r.name.trim(), r.value]));

const sameSet = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x) => b.includes(x));

/** `POST /api/projects/:id/webhooks` body. */
export function toCreateInput(s: WebhookFormState): CreateWebhookInput {
  const headers = headerRecord(s.headers);
  if (s.personal) {
    return {
      name: s.name.trim(),
      url: s.url.trim(),
      format: s.format,
      personal: true,
      ...(s.secretMode === 'set' && s.secret ? { secret: s.secret } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      enabled: s.enabled,
    };
  }
  return {
    name: s.name.trim(),
    url: s.url.trim(),
    format: s.format,
    events: s.events,
    toStatuses: s.events.some(isStatusEvent) && s.toStatuses.length > 0 ? s.toStatuses : null,
    ...(s.secretMode === 'set' && s.secret ? { secret: s.secret } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    enabled: s.enabled,
  };
}

/** `PATCH /api/webhooks/:id` body: only changed fields; write-only fields only when replaced or cleared. */
export function toUpdatePatch(s: WebhookFormState, w: Webhook): UpdateWebhookInput {
  const patch: UpdateWebhookInput = {};
  if (s.name.trim() !== w.name) patch.name = s.name.trim();
  if (s.url.trim()) patch.url = s.url.trim();
  if (s.format !== w.format) patch.format = s.format;
  if (!sameSet(s.events, w.events)) patch.events = s.events;
  const toStatuses = s.events.some(isStatusEvent) && s.toStatuses.length > 0 ? s.toStatuses : null;
  if (toStatuses === null ? w.toStatuses !== null : w.toStatuses === null || !sameSet(toStatuses, w.toStatuses)) {
    patch.toStatuses = toStatuses;
  }
  if (s.secretMode === 'set' && s.secret) patch.secret = s.secret;
  if (s.secretMode === 'clear' && w.hasSecret) patch.secret = null;
  if (s.headersMode === 'replace') {
    const headers = headerRecord(s.headers);
    patch.headers = Object.keys(headers).length > 0 ? headers : null;
  }
  return patch;
}

/** Delivery status badge tones (`<Badge tone>`): pending amber, sending accent, success green, failed red. */
export const DELIVERY_STATUS_TONES: Record<DeliveryStatus, BadgeTone> = {
  pending: 'amber',
  sending: 'accent',
  success: 'green',
  failed: 'red',
};

// ---------------------------------------------------------------------------
// Settings tab: status chips, the nav suffix and the one-line summary of a webhook card
// ---------------------------------------------------------------------------

/**
 * `delivering` = enabled; `failing` = enabled but the last deliveries failed (`consecutiveFailures > 0`); `off` =
 * switched off by hand; `disabled` = the server disabled it after failures.
 */
export type WebhookStatus = 'delivering' | 'failing' | 'off' | 'disabled';

type StatusFields = Pick<Webhook, 'enabled' | 'disabledReason'> & Partial<Pick<Webhook, 'consecutiveFailures'>>;

export function webhookStatus(w: StatusFields): WebhookStatus {
  if (w.enabled) return (w.consecutiveFailures ?? 0) > 0 ? 'failing' : 'delivering';
  return w.disabledReason ? 'disabled' : 'off';
}

export const WEBHOOK_STATUS_TONES: Record<WebhookStatus, BadgeTone> = {
  delivering: 'green',
  failing: 'amber',
  off: 'neutral',
  disabled: 'red',
};

/** Chip text: `Delivering`, `Off`, `Disabled after 10 failures` (from the server's `disabledReason`). */
export function webhookStatusLabel(w: StatusFields): string {
  switch (webhookStatus(w)) {
    case 'delivering':
      return 'Delivering';
    case 'failing':
      return `Failing ×${w.consecutiveFailures}`;
    case 'off':
      return 'Off';
    default: {
      const m = /^(\d+)\s+consecutive failed/i.exec(w.disabledReason ?? '');
      return m ? `Disabled after ${m[1]} failures` : `Disabled: ${w.disabledReason}`;
    }
  }
}

/** Webhooks the server disabled (the red "N disabled" suffix of the Settings nav). */
export function disabledCount(webhooks: readonly StatusFields[] | undefined): number {
  return (webhooks ?? []).filter((w) => webhookStatus(w) === 'disabled').length;
}

/** Short words for the events summary; anything else falls back to `eventLabel`. */
const SHORT_EVENT_LABELS: Partial<Record<WebhookEventType, string>> = {
  'task.created': 'new tasks',
  'task.updated': 'task edits',
  'task.deleted': 'deleted tasks',
  'task.claimed': 'claims',
  'task.released': 'releases',
  'task.orphaned': 'orphaned',
  'task.due_soon': 'due soon',
  'task.overdue': 'overdue',
  'task.returned': 'send-backs',
  'task.handoff': 'handoffs',
  'task.gate_checked': 'gate checks',
  'task.review_recorded': 'review verdicts',
  'task.archived': 'archived',
  'task.unarchived': 'unarchived',
  'task.restored': 'restored',
  'task.linked': 'linked',
  'task.unlinked': 'unlinked',
  'task.dependencies_changed': 'dependencies',
  'task.relations_changed': 'relations',
  'subtask.created': 'new subtasks',
  'subtask.updated': 'subtask edits',
  'subtask.deleted': 'deleted subtasks',
  'criterion.added': 'new criteria',
  'criterion.updated': 'criteria ticks',
  'criterion.removed': 'removed criteria',
  'note.added': 'notes',
  'links.changed': 'links',
  'pr.linked': 'PR key links',
  'document.attached': 'documents',
  'document.deleted': 'deleted documents',
  'question.asked': 'questions',
  'question.answered': 'answers',
  'question.cancelled': 'cancelled questions',
  'comment.added': 'comments',
  'comment.edited': 'comment edits',
  'comment.deleted': 'deleted comments',
  'comment.mentioned': 'mentions',
  'message.posted': 'messages',
  'agent.registered': 'agents',
  'agent.stale': 'stale agents',
  'agent.resumed': 'resumed agents',
  'agent.removed': 'removed agents',
  'agent.restored': 'restored agents',
  'agent.role_changed': 'agent roles',
  'agent.description_changed': 'agent descriptions',
  'agent.paused': 'paused agents',
  'agent.unpaused': 'resumed (unpaused) agents',
  'agent.stop_requested': 'stop requests',
  'agent.stop_cancelled': 'cancelled stop requests',
  'agent.stop_acknowledged': 'stopped agents',
  'project.notes_updated': 'project notes',
  'project.updated': 'project edits',
  'project.dod_seeded': 'default Definition of Done seeded',
  'project.member_added': 'new project members',
  'project.member_removed': 'removed project members',
  'project.member_role_changed': 'project member roles',
  'project.visibility_changed': 'project visibility',
  'user.invited': 'invites',
  'invite.accepted': 'accepted invites',
  'project.imported': 'imports',
  'decision.proposed': 'proposed decisions',
  'decision.accepted': 'accepted decisions',
  'decision.rejected': 'rejected decisions',
  'decision.superseded': 'superseded decisions',
  'decision.updated': 'decision edits',
  'decision.voted': 'decision votes',
  'decision.revoked': 'revoked grants',
  'lease.acquired': 'lease acquisitions',
  'lease.released': 'lease releases',
  'lease.queued': 'lease queue entries',
  'reservation.created': 'number reservations',
  'reservation.released': 'released reservations',
  'label.created': 'new labels',
  'label.updated': 'label edits',
  'label.deleted': 'deleted labels',
  'app_type.created': 'new app types',
  'app_type.updated': 'app type edits',
  'app_type.deleted': 'deleted app types',
  'field.created': 'new fields',
  'field.updated': 'field edits',
  'field.deleted': 'deleted fields',
  'view.created': 'new views',
  'view.updated': 'view edits',
  'view.deleted': 'deleted views',
  'sprint.created': 'new sprints',
  'sprint.updated': 'sprint edits',
  'sprint.started': 'started sprints',
  'sprint.completed': 'completed sprints',
  'sprint.deleted': 'deleted sprints',
};

const STATUS_WORDS: Record<Status, string> = {
  todo: 'todo',
  in_progress: 'in progress',
  in_review: 'in review',
  blocked: 'blocked',
  done: 'done',
};

/**
 * `3 events · questions, blocked, done`: the count, then short labels in subscription order; a status event
 * expands to the subscribed `toStatuses` (or `status changes` when it is every status). Duplicates collapse.
 */
export function eventsSummary(w: Pick<Webhook, 'events' | 'toStatuses'>): string {
  const n = w.events.length;
  const labels: string[] = [];
  const push = (l: string) => {
    if (!labels.includes(l)) labels.push(l);
  };
  for (const t of w.events) {
    if (isStatusEvent(t)) {
      const prefix = t.startsWith('subtask.') ? 'subtask ' : '';
      if (w.toStatuses && w.toStatuses.length > 0) w.toStatuses.forEach((s) => push(`${prefix}${STATUS_WORDS[s]}`));
      else push(`${prefix}status changes`);
    } else {
      push(SHORT_EVENT_LABELS[t] ?? eventLabel(t));
    }
  }
  const head = countLabel(n, 'event');
  return labels.length > 0 ? `${head} · ${labels.join(', ')}` : head;
}

/** `last delivery HTTP 200, 4m ago` / `last delivery failed, 1h ago` / `no deliveries yet`. */
export function lastDeliveryText(last: Webhook['lastDelivery'], now: number = Date.now()): string {
  if (!last) return 'no deliveries yet';
  const result = last.responseStatus !== null ? `HTTP ${last.responseStatus}` : last.status;
  return `last delivery ${result}, ${timeAgo(last.at, now)}`;
}

/** The meta line of a webhook card: `3 events · questions, blocked, done · last delivery HTTP 200, 4m ago`. */
export function webhookMetaLine(
  w: Pick<Webhook, 'events' | 'toStatuses' | 'lastDelivery'> & { userId?: string | null },
  now: number = Date.now(),
): string {
  return `${w.userId ? 'my notifications' : eventsSummary(w)} · ${lastDeliveryText(w.lastDelivery, now)}`;
}

/** `HTTP 404 · channel_not_found` of a delivery row (the "Recent deliveries" grid of a disabled card). */
export function deliveryOutcome(d: { responseStatus: number | null; error: string | null }): string {
  return [d.responseStatus !== null ? `HTTP ${d.responseStatus}` : null, d.error].filter(Boolean).join(' · ') || '—';
}
