import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BADGE_RING_CLASSES, BADGE_TONE_CLASSES } from '@/lib/common/tones';
import { Badge, badgeVariants } from './Badge';

describe('Badge', () => {
  it('maps tones to token classes', () => {
    expect(BADGE_TONE_CLASSES.neutral).toBe('bg-chip text-fg-body');
    expect(BADGE_TONE_CLASSES.accent).toBe('bg-accent-chip text-accent-text');
    expect(BADGE_TONE_CLASSES.purple).toBe('bg-purple-chip text-purple-text');
    expect(BADGE_TONE_CLASSES.amber).toBe('bg-amber-chip text-amber-text');
    expect(BADGE_TONE_CLASSES.green).toBe('bg-green-chip text-green-text');
    expect(BADGE_TONE_CLASSES.red).toBe('bg-red-bg text-red-text');
    expect(badgeVariants({ tone: 'green' })).toContain('bg-green-chip text-green-text');
  });

  it('renders a pill with the tone classes; semantic = weight 600, mono = id chip', () => {
    const plain = renderToStaticMarkup(<Badge tone="amber">agent idle</Badge>);
    expect(plain).toMatch(/^<span/);
    expect(plain).toContain('rounded-full');
    expect(plain).toContain('px-2 py-px text-xs');
    expect(plain).toContain('bg-amber-chip text-amber-text');
    expect(plain).not.toContain('font-semibold');
    expect(plain).not.toContain('font-mono');

    expect(
      renderToStaticMarkup(
        <Badge tone="purple" semantic>
          needs input
        </Badge>,
      ),
    ).toContain('font-semibold');

    const id = renderToStaticMarkup(<Badge mono>#142</Badge>);
    expect(id).toContain('font-mono');
    expect(id).toContain('text-[11px]');
    // tailwind-merge drops text-xs; leading-4 keeps its 16px line.
    expect(id).toContain('leading-4');
    expect(id).not.toMatch(/\btext-xs\b/);
    expect(id).toContain('bg-chip');
  });

  it('a className override wins (cn) and `tip` becomes a tooltip trigger', () => {
    const html = renderToStaticMarkup(
      <Badge tone="purple" solid semantic className="px-2.5 py-0.5" tip="3 open questions">
        3
      </Badge>,
    );
    const cls = /class="([^"]*)"/.exec(html)![1]!.split(' ');
    expect(cls).toEqual(expect.arrayContaining(['px-2.5', 'py-0.5']));
    expect(cls).not.toContain('px-2');
    expect(cls).not.toContain('py-px');
    expect(html).toContain('data-tip="3 open questions"');
    expect(html).toContain('data-state="closed"');
    expect(html).not.toContain('title=');
  });

  describe('v2 variants (opt-in)', () => {
    /** Class list of the root span. */
    const classesOf = (html: string) => /class="([^"]*)"/.exec(html)![1]!.split(' ');

    it('no new prop = the v1 class string', () => {
      expect(classesOf(renderToStaticMarkup(<Badge tone="amber">x</Badge>)).join(' ')).toBe(
        'inline-flex items-center whitespace-nowrap rounded-full px-2 py-px text-xs bg-amber-chip text-amber-text',
      );
      expect(classesOf(renderToStaticMarkup(<Badge mono>#1</Badge>)).join(' ')).toBe(
        'inline-flex items-center whitespace-nowrap rounded-full px-2 py-px bg-chip text-fg-body font-mono text-[11px] leading-4',
      );
      expect(
        classesOf(
          renderToStaticMarkup(
            <Badge tone="green" semantic>
              done
            </Badge>,
          ),
        ).join(' '),
      ).toBe(
        'inline-flex items-center whitespace-nowrap rounded-full px-2 py-px text-xs bg-green-chip text-green-text font-semibold',
      );
      expect(badgeVariants({ tone: 'red' })).toBe(
        'inline-flex items-center whitespace-nowrap rounded-full px-2 py-px text-xs bg-red-bg text-red-text',
      );
      // No leading slot either: children only.
      expect(renderToStaticMarkup(<Badge>x</Badge>)).toMatch(/^<span class="[^"]*">x<\/span>$/);
    });

    it('ring on neutral = transparent background + neutral data ring, text stays fg-body (Data family)', () => {
      const cls = classesOf(
        renderToStaticMarkup(
          <Badge mono ring>
            #142
          </Badge>,
        ),
      );
      expect(cls).toContain('bg-transparent');
      expect(cls).not.toContain('bg-chip');
      expect(cls).toContain('text-fg-body');
      expect(cls).toContain(BADGE_RING_CLASSES.neutral);
      expect(cls).toContain('font-mono');
    });

    it('ring on amber / a model tone keeps the tint and adds the tone ring', () => {
      const amber = classesOf(
        renderToStaticMarkup(
          <Badge tone="amber" ring>
            overrun
          </Badge>,
        ),
      );
      expect(amber).toEqual(expect.arrayContaining(['bg-amber-chip', 'text-amber-text', BADGE_RING_CLASSES.amber]));
      expect(amber).not.toContain('bg-transparent');
      const opus = classesOf(
        renderToStaticMarkup(
          <Badge tone="opus" ring mono>
            opus
          </Badge>,
        ),
      );
      expect(opus).toEqual(expect.arrayContaining(['bg-opus-chip', 'text-opus-text', BADGE_RING_CLASSES.opus]));
    });

    it('shape square drops rounded-full / px-2 / text-xs (Priority family)', () => {
      const cls = classesOf(renderToStaticMarkup(<Badge shape="square">P2</Badge>));
      expect(cls).toEqual(
        expect.arrayContaining([
          'rounded-[4px]',
          'px-[5px]',
          'font-mono',
          'text-[11px]',
          'leading-4',
          'font-semibold',
          'bg-chip',
        ]),
      );
      for (const gone of ['rounded-full', 'px-2', 'text-xs']) expect(cls).not.toContain(gone);
      // P3 = square + ring on neutral.
      const p3 = classesOf(
        renderToStaticMarkup(
          <Badge shape="square" ring>
            P3
          </Badge>,
        ),
      );
      expect(p3).toEqual(expect.arrayContaining(['rounded-[4px]', 'bg-transparent', BADGE_RING_CLASSES.neutral]));
    });

    it('solid replaces the tint (P0 = red solid) and is ignored for a tone without a solid entry', () => {
      const p0 = classesOf(
        renderToStaticMarkup(
          <Badge tone="red" shape="square" solid>
            P0
          </Badge>,
        ),
      );
      expect(p0).toEqual(expect.arrayContaining(['bg-red-solid', 'text-white']));
      expect(p0).not.toContain('bg-red-bg');
      expect(p0).not.toContain('text-red-text');

      const opus = renderToStaticMarkup(
        <Badge tone="opus" solid>
          opus
        </Badge>,
      );
      expect(classesOf(opus)).toEqual(classesOf(renderToStaticMarkup(<Badge tone="opus">opus</Badge>)));
    });

    it('icon renders before the children; root gets gap-[5px] pl-1.5 (Alert family)', () => {
      const html = renderToStaticMarkup(
        <Badge tone="red" semantic icon={<svg data-testid="ic" aria-hidden="true" />}>
          failed
        </Badge>,
      );
      expect(html).toMatch(/^<span class="[^"]*"><svg data-testid="ic" aria-hidden="true"><\/svg>failed<\/span>$/);
      const cls = classesOf(html);
      expect(cls).toEqual(expect.arrayContaining(['gap-[5px]', 'pl-1.5', 'px-2', 'bg-red-bg', 'font-semibold']));
      // icon wins over dot
      const both = renderToStaticMarkup(
        <Badge icon={<svg />} dot="green">
          x
        </Badge>,
      );
      expect(both).not.toContain('size-1.5');
      expect(classesOf(both)).toContain('pl-1.5');
    });

    it('dot renders a leading aria-hidden 6px circle; root gets gap-[5px], padding stays px-2 (State family)', () => {
      const html = renderToStaticMarkup(
        <Badge tone="green" semantic dot="green">
          merged
        </Badge>,
      );
      expect(html).toMatch(
        /^<span class="[^"]*"><span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-green"><\/span>merged<\/span>$/,
      );
      const cls = classesOf(html);
      expect(cls).toEqual(expect.arrayContaining(['gap-[5px]', 'px-2']));
      expect(cls).not.toContain('pl-1.5');
      expect(html).not.toContain('outline');
    });

    it('dotPending rings the dot in its own colour with a 1.5px gap', () => {
      const html = renderToStaticMarkup(
        <Badge tone="amber" dot="amber" dotPending>
          CI pending
        </Badge>,
      );
      expect(html).toContain(
        'class="size-1.5 shrink-0 rounded-full bg-amber outline-1 outline-offset-[1.5px] outline-amber"',
      );
      expect(
        renderToStaticMarkup(
          <Badge dot="idle" dotPending>
            x
          </Badge>,
        ),
      ).toContain('outline-dot-idle');
      // dotPending alone (no dot) renders nothing extra.
      expect(renderToStaticMarkup(<Badge dotPending>x</Badge>)).toBe(renderToStaticMarkup(<Badge>x</Badge>));
    });

    it('bare overrides tone, ring and solid colours (measurement)', () => {
      const cls = classesOf(
        renderToStaticMarkup(
          <Badge tone="red" ring solid bare>
            M
          </Badge>,
        ),
      );
      expect(cls).toEqual(expect.arrayContaining(['bg-transparent', 'shadow-none', 'px-0.5', 'text-muted']));
      for (const gone of [
        'bg-amber-chip',
        'bg-amber',
        'text-amber-text',
        'text-white',
        'px-2',
        BADGE_RING_CLASSES.amber,
      ]) {
        expect(cls).not.toContain(gone);
      }
    });

    it('bare + amber tone gives amber text without a box', () => {
      const cls = classesOf(
        renderToStaticMarkup(
          <Badge tone="amber" bare>
            M
          </Badge>,
        ),
      );
      expect(cls).toEqual(expect.arrayContaining(['bg-transparent', 'shadow-none', 'px-0.5', 'text-amber-text']));
      expect(cls).not.toContain('text-muted');
      expect(cls).not.toContain('bg-amber-chip');
    });

    it('bare keeps px-0.5 with an icon (wins over the icon lead padding)', () => {
      const cls = classesOf(
        renderToStaticMarkup(
          <Badge bare icon={<i />}>
            M
          </Badge>,
        ),
      );
      expect(cls).toContain('px-0.5');
      expect(cls).not.toContain('pl-1.5');
    });

    it('className still wins over the new variants', () => {
      const cls = classesOf(
        renderToStaticMarkup(
          <Badge shape="square" className="px-2.5">
            P1
          </Badge>,
        ),
      );
      expect(cls).toContain('px-2.5');
      expect(cls).not.toContain('px-[5px]');
    });
  });
});
