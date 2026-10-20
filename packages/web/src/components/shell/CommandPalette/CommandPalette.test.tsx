import { type Agent, SEARCH_MARK_END as E, SEARCH_MARK_START as S, type SearchHit } from '@awm/shared';
import { createRef } from 'react';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { paletteGroups } from '@/lib/nav/search';
import { renderStatic } from '@/test/renderStatic';
import { CommandPalette, PaletteInputRow, SearchButton } from './CommandPalette';
import { optionId, PaletteResults } from './PaletteResults';
import { SearchOptions } from './SearchOptions';
import { type TaskActionsHandle, TaskActionsView } from './TaskActionsView';

const hit = (over: Partial<SearchHit>): SearchHit => ({
  kind: 'task',
  id: 't1',
  projectId: 'p1',
  projectName: 'AWM',
  taskId: 't1',
  taskTitle: 'Deploy the board',
  taskStatus: 'in_progress',
  archived: false,
  title: `${S}Deploy${E} the board`,
  snippet: `run ${S}deploy${E}.mjs`,
  fromName: null,
  ...over,
});

describe('PaletteResults', () => {
  it('renders grouped options with marks, context, status and the active row', () => {
    const groups = paletteGroups(
      [],
      [
        hit({}),
        hit({ kind: 'note', id: 'n1', title: '', snippet: `${S}deploy${E} failed`, archived: true }),
        hit({ kind: 'message', id: 'm1', taskId: null, taskTitle: null, taskStatus: null, title: '', fromName: null }),
      ],
    );
    const html = renderStatic(
      <PaletteResults groups={groups} activeKey="note:n1" onPick={() => {}} onHover={() => {}} />,
    );
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-label="Tasks"');
    expect(html).toContain('aria-label="Note entries"');
    expect(html).toContain('<mark class="rounded-sm bg-amber-chip px-0.5 text-amber-text">Deploy</mark>');
    expect(html).toContain('In progress');
    expect(html).toContain(`id="${optionId('note:n1')}" role="option" aria-selected="true"`);
    expect(html).toContain(`id="${optionId('task:t1')}" role="option" aria-selected="false"`);
    // A note shows its task as heading and is flagged archived; a message names the human.
    expect(html).toContain('AWM · archived');
    expect(html).toContain('Message from the human');
  });
});

describe('PaletteResults task row chips', () => {
  const html = (h: SearchHit) =>
    renderStatic(
      <PaletteResults groups={paletteGroups([], [h])} activeKey={null} onPick={() => {}} onHover={() => {}} />,
    );

  it('puts the State chip on the right edge, with a Meta `archived` chip before it for an archived task', () => {
    const live = html(hit({ taskKey: 'AWM-7' }));
    expect(live).toContain('In progress');
    expect(live).not.toContain('>archived<');
    expect(live).toContain('data-task-key');

    const archived = html(hit({ archived: true, taskStatus: 'done' }));
    expect(archived).toContain('>archived</span>');
    expect(archived.indexOf('>archived</span>')).toBeLessThan(archived.indexOf('>Done</span>'));
    // Meta family: a plain neutral tint, no ring.
    expect(archived).toContain('bg-chip text-fg-body');
    // The chip replaces the `· archived` suffix of the context line.
    expect(archived).not.toContain('AWM · archived');
  });
});

describe('PaletteResults alerts and agent rows', () => {
  it('shows at most one Alert chip (the most urgent), before the State chip', () => {
    const h = hit({
      taskStatus: 'in_progress',
      openQuestions: 1,
      orphaned: true,
      dueDate: '2020-01-01',
      assignedAgent: {
        id: 'a1',
        name: 'claude-x',
        lastSeenAt: '2020-01-01T00:00:00Z',
        staleAt: '2020-01-01T00:00:00Z',
      },
    });
    const html = renderStatic(
      <PaletteResults groups={paletteGroups([], [h])} activeKey={null} onPick={() => {}} onHover={() => {}} />,
    );
    expect(html).toContain('needs input');
    expect(html).not.toContain('>orphaned<');
    expect(html).not.toContain('overdue');
    expect(html.indexOf('needs input')).toBeLessThan(html.indexOf('In progress'));
    // A hit without the alert data has no alert.
    const plain = renderStatic(
      <PaletteResults groups={paletteGroups([], [hit({})])} activeKey={null} onPick={() => {}} onHover={() => {}} />,
    );
    expect(plain).not.toContain('needs input');
  });

  it('takes the alert from the hit itself (overdue todo task)', () => {
    const h = hit({
      taskStatus: 'todo',
      openQuestions: 0,
      orphaned: false,
      dueDate: '2020-01-01',
      assignedAgent: null,
    });
    const html = renderStatic(
      <PaletteResults groups={paletteGroups([], [h])} activeKey={null} onPick={() => {}} onHover={() => {}} />,
    );
    expect(html).toContain('overdue');
  });

  it('renders an agent row with its name, dot and state word', () => {
    const agent = {
      id: 'a1',
      name: 'claude-code-cc0d5a',
      lastSeenAt: new Date().toISOString(),
      staleAt: null,
    } as Agent;
    const html = renderStatic(
      <PaletteResults
        groups={paletteGroups([], [], [agent])}
        activeKey="agent:a1"
        onPick={() => {}}
        onHover={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Agents"');
    expect(html).toContain(
      `id="${optionId('agent:a1')}" role="option" aria-selected="true" aria-label="claude-code-cc0d5a"`,
    );
    expect(html).toContain('>Live</span>');
    expect(html).toContain('viewBox="0 0 12 12"');
  });
});

describe('PaletteResults (field hits)', () => {
  it('labels a field value hit "Field on <task>" with the value as snippet', () => {
    const groups = paletteGroups(
      [],
      [hit({ kind: 'field', id: 'f1', title: 'Severity', snippet: `${S}high${E} impact` })],
    );
    const html = renderStatic(<PaletteResults groups={groups} activeKey={null} onPick={() => {}} onHover={() => {}} />);
    expect(html).toContain('aria-label="Fields"');
    expect(html).toContain('aria-label="Field on Deploy the board"');
    expect(html).toContain('<mark class="rounded-sm bg-amber-chip px-0.5 text-amber-text">high</mark>');
  });
});

describe('PaletteResults task key', () => {
  it('shows the task key on a hit and keeps the server order (exact key hit first)', () => {
    const groups = paletteGroups(
      [],
      [
        hit({ id: 't2', taskId: 't2', taskKey: 'AWM-12', title: 'Exact' }),
        hit({ id: 't3', taskId: 't3', taskKey: null, title: 'Other' }),
      ],
    );
    const html = renderStatic(
      <PaletteResults groups={groups} activeKey="task:t2" onPick={() => {}} onHover={() => {}} />,
    );
    expect(html).toContain('>AWM-12<');
    expect(html.indexOf('Exact')).toBeLessThan(html.indexOf('Other'));
    expect(html.match(/data-task-key/g)).toHaveLength(1);
  });
});

describe('TaskActionsView', () => {
  it('lists the task actions with the current state checked', () => {
    const task = {
      id: 't1',
      projectId: 'p1',
      status: 'in_progress',
      milestoneId: null,
      labels: [{ id: 'l1', name: 'bug', color: 'red' }],
    };
    const html = renderStatic(
      <TaskActionsView
        target={{ taskId: 't1', projectId: 'p1', title: 'Deploy the board' }}
        q=""
        cursor={1}
        onHover={() => {}}
        onDone={() => {}}
        handleRef={createRef<TaskActionsHandle>()}
        onState={() => {}}
      />,
      {
        data: [
          [keys.task('t1'), task],
          [keys.project('p1'), { id: 'p1', reviewRequired: false }],
          [keys.milestones('p1'), [{ id: 'm1', name: 'Infra' }]],
          [
            keys.labels('p1'),
            [
              { id: 'l1', name: 'bug' },
              { id: 'l2', name: 'docs' },
            ],
          ],
        ],
      },
    );
    expect(html).toContain('Actions: Deploy the board');
    for (const label of [
      'Open task',
      'Copy task id',
      'Status: In progress',
      'Milestone: Infra',
      'Label: bug',
      'Label: docs',
    ]) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain('Status: In review');
    expect(html).not.toContain('Milestone: none');
    expect(html).toContain(`id="${optionId('action:copy-id')}" role="option" aria-selected="true"`);
    expect(html).toContain(
      `id="${optionId('action:label:l1')}" role="option" aria-selected="false" aria-checked="true"`,
    );
    expect(html).toContain(
      `id="${optionId('action:label:l2')}" role="option" aria-selected="false" aria-checked="false"`,
    );
  });
});

describe('CommandPalette / SearchButton', () => {
  it('renders nothing while closed (the dialog is portalled when open) and an icon button', () => {
    expect(renderStatic(<CommandPalette open={false} onOpenChange={() => {}} />)).toBe('');
    const button = renderStatic(<SearchButton onClick={() => {}} />);
    expect(button).toContain('aria-label="Search everything"');
    expect(button).toContain('data-tip="Search everything"');
  });
});

describe('SearchOptions', () => {
  const html = (mode: 'fts' | 'hybrid', kinds: Parameters<typeof SearchOptions>[0]['kinds'] = []) =>
    renderStatic(<SearchOptions mode={mode} onMode={() => {}} kinds={kinds} onKinds={() => {}} />);

  it('shows Keyword / Semantic with tips and "All kinds" while no kind is picked', () => {
    const fts = html('fts');
    expect(fts).toContain('aria-label="Search mode"');
    expect(fts).toContain('data-tip="Full-text match"');
    expect(fts).toContain('data-tip="Full-text and semantic (embeddings) ranking"');
    expect(fts).toContain('Keyword');
    expect(fts).toContain('Semantic');
    expect(fts).toContain('All kinds');
    // The selected tab is the active mode.
    expect(fts.indexOf('aria-selected="true"')).toBeLessThan(fts.indexOf('Semantic'));
    const hybrid = html('hybrid');
    expect(hybrid.indexOf('aria-selected="true"')).toBeGreaterThan(hybrid.indexOf('Keyword'));
  });

  it('summarises the picked kinds', () => {
    const picked = html('fts', ['task', 'decision']);
    expect(picked).toContain('2 kinds');
    expect(picked).not.toContain('All kinds');
  });
});

describe('PaletteInputRow', () => {
  it('frames the field with a search icon on the left and an `esc` keycap on the right', () => {
    const html = renderStatic(
      <PaletteInputRow>
        <input aria-label="Search" />
      </PaletteInputRow>,
    );
    expect(html.indexOf('<svg')).toBeLessThan(html.indexOf('aria-label="Search"'));
    expect(html.indexOf('aria-label="Search"')).toBeLessThan(html.indexOf('>esc</kbd>'));
    expect(html).toContain('right-2.5');
  });

  it('hides the `esc` keycap below sm so it cannot cover the placeholder', () => {
    const html = renderStatic(
      <PaletteInputRow>
        <input aria-label="Search" />
      </PaletteInputRow>,
    );
    expect(html).toMatch(/<kbd[^>]*max-sm:hidden[^>]*>esc<\/kbd>/);
  });
});

describe('PaletteResults date and score', () => {
  const html = (h: SearchHit) =>
    renderStatic(
      <PaletteResults groups={paletteGroups([], [h])} activeKey={null} onPick={() => {}} onHover={() => {}} />,
    );

  it('shows the hit date as a relative time and nothing when absent', () => {
    expect(html(hit({ date: '2020-01-02T03:04:05.000Z' }))).toContain('<time dateTime="2020-01-02T03:04:05.000Z"');
    expect(html(hit({ date: null }))).not.toContain('<time');
    expect(html(hit({}))).not.toContain('<time');
  });

  it('keeps the date in its own non-truncating slot after the context', () => {
    const out = html(hit({ date: '2020-01-02T03:04:05.000Z' }));
    const slot = out.slice(out.indexOf('data-hit-date'));
    expect(slot).toMatch(/^data-hit-date="true" class="[^"]*shrink-0[^"]*"> · <time/);
  });

  it('shows a hybrid score with its tip, and none for a keyword hit', () => {
    const out = html(hit({ score: 0.016393 }));
    expect(out).toContain('0.016');
    expect(out).toContain('data-tip="Relevance (hybrid ranking)"');
    const fts = html(hit({}));
    expect(fts).not.toContain('data-score');
    expect(fts).not.toContain('Relevance');
  });
});
