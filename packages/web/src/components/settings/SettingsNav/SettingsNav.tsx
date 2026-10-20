import { Link } from 'react-router';
import { Badge } from '@/components/ui/Badge';
import { navItemVariants } from '@/components/ui/NavItem';
import { SETTINGS_SECTIONS, type SettingsSectionId } from './sections';

/**
 * Anchor nav of the Settings tab: a sticky column on wide screens (`flex 1 1 170px`), a horizontally scrolling
 * row when the content wraps below it. The active item is the blue accent row (V14 `.ni.on`); Webhooks carries a red ringed
 * "N disabled" chip while the server has disabled some (sans 12px, not mono: a mono chip would widen the 170px column).
 */
export function SettingsNav({
  active,
  disabledWebhooks = 0,
}: {
  active: SettingsSectionId;
  disabledWebhooks?: number;
}) {
  return (
    <nav
      aria-label="Settings sections"
      className="flex max-w-full flex-[1_1_170px] gap-0.5 lg:flex-[0_0_170px] overflow-x-auto max-lg:-mx-1 max-lg:px-1 lg:sticky lg:top-4 lg:flex-col lg:overflow-visible"
    >
      {SETTINGS_SECTIONS.map((s) => {
        const isActive = s.id === active;
        return (
          <Link
            key={s.id}
            to={{ hash: `#${s.id}` }}
            aria-current={isActive ? 'true' : undefined}
            className={navItemVariants({ active: isActive, tone: 'neutral' })}
          >
            <span>{s.label}</span>
            {s.id === 'webhooks' && disabledWebhooks > 0 && (
              <Badge tone="red" ring tip="Disabled by the server after repeated failures">
                {`${disabledWebhooks} disabled`}
              </Badge>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
