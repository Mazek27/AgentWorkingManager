import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { segTab, segTrack } from '@/test/referenceClasses';
import { Tabs, TabsContent, TabsList, TabsTrigger, tabsListVariants, tabsTriggerVariants } from './Tabs';

const sameClasses = (a: string, b: string) => expect(new Set(a.split(/\s+/))).toEqual(new Set(b.split(/\s+/)));

describe('Tabs', () => {
  it('segmented variants reproduce segTrack / segTab', () => {
    sameClasses(tabsListVariants({ variant: 'segmented' }), segTrack);
    sameClasses(tabsTriggerVariants({ variant: 'segmented', active: true }), segTab(true));
    sameClasses(tabsTriggerVariants({ variant: 'segmented', active: false }), segTab(false));
  });

  it('underline variant is the ProjectTabs tab; without `active` the state follows aria-selected', () => {
    expect(tabsTriggerVariants({ variant: 'underline', active: true })).toContain('border-fg font-semibold text-fg');
    expect(tabsTriggerVariants({ variant: 'underline', active: false })).toContain('border-transparent text-muted');
    const aria = tabsTriggerVariants({ variant: 'underline' });
    expect(aria).toContain('aria-selected:border-fg');
    expect(aria).not.toContain('data-[state');
    expect(tabsListVariants({ variant: 'underline' })).toContain('-mb-px');
  });

  it('renders a tablist with tabs and the active panel', () => {
    const html = renderToStaticMarkup(
      <Tabs defaultValue="a">
        <TabsList aria-label="Sections">
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
        <TabsContent value="a">Panel A</TabsContent>
        <TabsContent value="b">Panel B</TabsContent>
      </Tabs>,
    );
    expect(html).toContain('role="tablist"');
    expect([...html.matchAll(/role="tab"/g)]).toHaveLength(2);
    expect(html).toMatch(/aria-selected="true"[^>]*>A</);
    expect(html).toContain('Panel A');
    expect(html).not.toContain('Panel B');
  });
});
