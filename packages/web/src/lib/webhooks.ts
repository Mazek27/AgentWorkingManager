import {
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_LIMITS,
  WEBHOOK_PRESET_EVENTS,
  WEBHOOK_PRESET_TO_STATUSES,
  WEBHOOK_SECRET_MIN,
  WEBHOOK_STATUS_EVENTS,
  webhookHeaderNameError,
} from '@awm/shared';
import type {
  CreateWebhookInput,
  DeliveryStatus,
  Status,
  UpdateWebhookInput,
  Webhook,
  WebhookEventType,
  WebhookFormat,
} from '@awm/shared';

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
  question: 'Questions',
  agent: 'Agent',
  message: 'Project',
  project: 'Project',
  template: 'Project',
};
const GROUP_ORDER = ['Task', 'Subtask', 'Questions', 'Notes & links', 'Agent', 'Project', 'Other'];

/** WEBHOOK_EVENT_TYPES (the shared activity enum minus webhook.*) grouped for the picker, in enum order. */
export function groupWebhookEvents(types: readonly WebhookEventType[] = WEBHOOK_EVENT_TYPES): Array<{ label: string; types: WebhookEventType[] }> {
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
  };
}

const filledRows = (rows: HeaderRow[]) => rows.filter((r) => r.name.trim() !== '' || r.value !== '');

/** Client-side checks mirroring the server schema (the server still validates); [] = ok. */
export function formProblems(s: WebhookFormState, editing: boolean): string[] {
  const problems: string[] = [];
  if (!s.name.trim()) problems.push('Name is required.');
  if (!editing && !s.url.trim()) problems.push('URL is required.');
  if (s.url.trim() && !/^https?:\/\//i.test(s.url.trim())) problems.push('URL must start with http:// or https://.');
  if (s.events.length === 0) problems.push('Pick at least one event.');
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

const sameSet = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x) => b.includes(x));

/** `POST /api/projects/:id/webhooks` body. */
export function toCreateInput(s: WebhookFormState): CreateWebhookInput {
  const headers = headerRecord(s.headers);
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

export const DELIVERY_STATUS_CLASSES: Record<DeliveryStatus, string> = {
  pending: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  sending: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  success: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  failed: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
};
