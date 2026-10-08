import { Link } from 'react-router';

export const SETTINGS_SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'dod', label: 'Definition of Done' },
  { id: 'templates', label: 'Templates' },
  { id: 'milestones', label: 'Milestones' },
  { id: 'webhooks', label: 'Webhooks' },
  { id: 'github', label: 'GitHub' },
  { id: 'export', label: 'Export and trash' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

/** The section a location hash points at (`#webhooks` -> `webhooks`); General without / with an unknown hash. */
export function activeSettingsSection(hash: string): SettingsSectionId {
  const id = hash.replace(/^#/, '');
  return SETTINGS_SECTIONS.some((s) => s.id === id) ? (id as SettingsSectionId) : 'general';
}

/**
 * Anchor nav of the Settings tab: a sticky column on wide screens (`flex 1 1 170px`), a horizontally scrolling
 * row when the content wraps below it. The active item is `surface-muted` + weight 600; Webhooks carries a red
 * "N disabled" suffix while the server has disabled some.
 */
export function SettingsNav({ active, disabledWebhooks = 0 }: { active: SettingsSectionId; disabledWebhooks?: number }) {
  return (
    <nav
      aria-label="Settings sections"
      className="flex max-w-full flex-[1_1_170px] gap-0.5 overflow-x-auto max-lg:-mx-1 max-lg:px-1 lg:sticky lg:top-4 lg:flex-col lg:overflow-visible"
    >
      {SETTINGS_SECTIONS.map((s) => {
        const isActive = s.id === active;
        return (
          <Link
            key={s.id}
            to={{ hash: `#${s.id}` }}
            aria-current={isActive ? 'true' : undefined}
            className={`flex shrink-0 items-center justify-between gap-2 whitespace-nowrap rounded-ctl px-2.5 py-2 text-sm transition-colors ${
              isActive ? 'bg-surface-muted font-semibold text-fg' : 'text-fg-body hover:bg-bg hover:text-fg'
            }`}
          >
            <span>{s.label}</span>
            {s.id === 'webhooks' && disabledWebhooks > 0 && (
              <span className="text-xs font-semibold text-red-text" title="Disabled by the server after repeated failures">
                {disabledWebhooks} disabled
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
