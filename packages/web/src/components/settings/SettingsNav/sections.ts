export const SETTINGS_SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'access', label: 'Access' },
  { id: 'editor', label: 'Editor' },
  { id: 'dod', label: 'Definition of Done' },
  { id: 'review', label: 'Review gate' },
  { id: 'criteria', label: 'Acceptance criteria' },
  { id: 'gates', label: 'Gates' },
  { id: 'agents', label: 'Agents' },
  { id: 'auto-resume', label: 'Auto-resume' },
  { id: 'tool-trace', label: 'Agent trace' },
  { id: 'templates', label: 'Templates' },
  { id: 'labels', label: 'Labels' },
  { id: 'app-types', label: 'App types' },
  { id: 'counters', label: 'Counters' },
  { id: 'fields', label: 'Custom fields' },
  { id: 'schedules', label: 'Recurring tasks' },
  { id: 'webhooks', label: 'Webhooks' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'digest', label: 'Project digest' },
  { id: 'board-review', label: 'Board review' },
  { id: 'github', label: 'GitHub' },
  { id: 'pull-requests', label: 'Pull requests' },
  { id: 'data', label: 'Data' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

/** The section a location hash points at (`#webhooks` -> `webhooks`); General without / with an unknown hash. */
export function activeSettingsSection(hash: string): SettingsSectionId {
  const raw = hash.replace(/^#/, '');
  const id = raw === 'export' || raw === 'import-remote' ? 'data' : raw;
  return SETTINGS_SECTIONS.some((s) => s.id === id) ? (id as SettingsSectionId) : 'general';
}
