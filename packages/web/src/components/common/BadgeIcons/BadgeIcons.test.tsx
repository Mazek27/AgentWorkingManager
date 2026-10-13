import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CheckIcon,
  ClockIcon,
  CrossIcon,
  DashedCircleIcon,
  FlagIcon,
  GlobeIcon,
  LockIcon,
  MODEL_TIER_BARS,
  ModelMeter,
  PauseIcon,
  QuestionIcon,
  StopIcon,
  WarningIcon,
} from './BadgeIcons';

const ICONS = [
  ['QuestionIcon', QuestionIcon, '0 0 12 12'],
  ['WarningIcon', WarningIcon, '0 0 12 12'],
  ['DashedCircleIcon', DashedCircleIcon, '0 0 12 12'],
  ['PauseIcon', PauseIcon, '0 0 12 12'],
  ['CheckIcon', CheckIcon, '0 0 12 12'],
  ['ClockIcon', ClockIcon, '0 0 12 12'],
  ['FlagIcon', FlagIcon, '0 0 10 12'],
  ['LockIcon', LockIcon, '0 0 12 12'],
  ['GlobeIcon', GlobeIcon, '0 0 12 12'],
  ['StopIcon', StopIcon, '0 0 12 12'],
  ['CheckIcon', CheckIcon, '0 0 12 12'],
  ['CrossIcon', CrossIcon, '0 0 12 12'],
] as const;

describe('BadgeIcons', () => {
  it.each(ICONS)('%s renders a decorative svg and passes className', (_n, Icon, viewBox) => {
    const html = renderToStaticMarkup(<Icon className="text-red" />);
    expect(html).toContain('<svg');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain(`viewBox="${viewBox}"`);
    expect(html).toContain('shrink-0');
    expect(html).toContain('text-red');
  });

  it.each([
    ['opus', 0],
    ['sonnet', 1],
    ['haiku', 2],
  ] as const)('ModelMeter %s dims %i bars', (model, dim) => {
    const html = renderToStaticMarkup(<ModelMeter model={model} className="x-cls" />);
    expect(html.match(/<rect/g)).toHaveLength(3);
    expect(html.match(/opacity="0.25"/g)?.length ?? 0).toBe(dim);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('x-cls');
    expect(MODEL_TIER_BARS[model]).toBe(3 - dim);
  });
});
