import type { Project, Subtask } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { absoluteTime } from '@/lib/format';
import { renderStatic } from '@/test/renderStatic';
import { SubtaskRow } from './SubtaskRow';

const project = { id: 'p1', rootPath: null, repoUrl: 'https://github.com/o/r' } as unknown as Project;

function subtask(over: Partial<Subtask> = {}): Subtask {
  return {
    id: 's1',
    taskId: 't1',
    title: 'Read the label list',
    status: 'todo',
    notes: null,
    position: 1,
    createdAt: '2026-10-08T10:00:00.000Z',
    updatedAt: '2026-10-08T10:00:00.000Z',
    files: [],
    commits: [],
    deletedAt: null,
    ...over,
  } as Subtask;
}

const noop = () => {};
const row = (s: Subtask, readOnly = false) =>
  renderStatic(
    <SubtaskRow
      subtask={s}
      projectId="p1"
      project={project}
      onStatusChange={noop}
      onRename={noop}
      onDelete={noop}
      readOnly={readOnly}
    />,
  );

describe('SubtaskRow', () => {
  it('ticks the checkbox of a done subtask and strikes its title through', () => {
    const html = row(subtask({ status: 'done' }));
    expect(html).toMatch(/<input type="checkbox"[^>]*aria-label="Done: Read the label list"[^>]*checked=""/);
    expect(html).toContain('data-tip="Done - untick to reopen"');
    expect(html).toContain('line-through');
    expect(row(subtask())).toContain('data-tip="To do - tick to mark done"');
  });

  it('highlights an in-progress row and badges blocked ones', () => {
    const html = row(subtask({ status: 'in_progress' }));
    expect(html).toContain('bg-accent-row');
    expect(html).toContain('>In progress</span>');
    expect(html).toContain('font-semibold');
    expect(row(subtask({ status: 'blocked' }))).toContain('>Blocked</span>');
  });

  it('gives the In progress and Blocked chips a State dot', () => {
    const dot = (status: 'in_progress' | 'blocked', tone: string) =>
      expect(row(subtask({ status }))).toMatch(
        new RegExp(
          `<span aria-hidden="true" class="size-1.5 shrink-0 rounded-full ${tone}"></span>(In progress|Blocked)</span>`,
        ),
      );
    dot('in_progress', 'bg-accent');
    dot('blocked', 'bg-amber');
  });

  it('keeps the commit link out of the row (it lives in Details) and counts links in the Details tooltip', () => {
    const html = row(subtask({ commits: ['aaaaaaa1111', 'bbbbbbb2222'], files: ['a.ts'] }));
    expect(html).not.toContain('href="https://github.com/o/r/commit/bbbbbbb2222"');
    expect(html).not.toContain('>bbbbbbb</a>');
    expect(html).toContain('data-tip="Status, notes and links (1 file · 2 commits)"');
    expect(html).toMatch(
      /aria-expanded="false" aria-controls="sub-s1-details" class="shrink-0 text-xs hover:text-fg text-accent-text"/,
    );
    expect(html).toContain('>Details</button>');
  });

  it('counts the note entries in the Details tooltip and marks Details', () => {
    const html = renderStatic(
      <SubtaskRow
        subtask={subtask({ files: ['a.ts'] })}
        projectId="p1"
        onStatusChange={noop}
        onRename={noop}
        onDelete={noop}
        entryCount={2}
      />,
    );
    expect(html).toContain('data-tip="Status, notes and links (2 note entries · 1 file)"');
    expect(
      renderStatic(
        <SubtaskRow
          subtask={subtask()}
          projectId="p1"
          onStatusChange={noop}
          onRename={noop}
          onDelete={noop}
          entryCount={1}
        />,
      ),
    ).toMatch(/class="shrink-0 text-xs hover:text-fg text-accent-text"/);
  });

  it('shows the planned model as a mono chip; none without a model', () => {
    expect(row(subtask({ model: 'sonnet' }))).toContain('aria-label="Model: sonnet"');
    expect(row(subtask({ model: null }))).not.toContain('Model:');
    expect(row(subtask())).not.toContain('Model:');
  });

  it('shows the measured effort as a mono chip with the token breakdown in its tooltip; none without effort', () => {
    const measuredAt = '2026-10-09T11:55:00.000Z';
    const html = row(
      subtask({
        effort: {
          seconds: 754,
          inputTokens: 30_000,
          outputTokens: 4_000,
          cacheReadTokens: 900_000,
          measuredAt,
          agentId: 'a1',
        },
      }),
    );
    expect(html).toContain('aria-label="Effort: 12m · 34k"');
    expect(html).toMatch(/<svg[^>]*viewBox="0 0 12 12"[^>]*><\/svg>|<svg[^>]*viewBox="0 0 12 12"/);
    expect(html).toMatch(/12m · 34k<\/span>/);
    expect(html).not.toContain(' tok');
    expect(html).toContain('font-mono');
    // The absolute local time (a tooltip string cannot tick like RelativeTime).
    expect(html).toContain(
      `data-tip="Time: 12m (754 s)\nTokens: 30,000 in · 4,000 out · 900,000 cache read\nMeasured ${absoluteTime(measuredAt)}"`,
    );
    expect(row(subtask({ effort: { seconds: 45, measuredAt, agentId: null } }))).toContain('>45s</span>');
    expect(row(subtask({ effort: null }))).not.toContain('Effort:');
    expect(row(subtask())).not.toContain('Effort:');
  });

  it('puts the In progress chip before the model chip', () => {
    const html = row(subtask({ status: 'in_progress', model: 'sonnet' }));
    expect(html.indexOf('>In progress</span>')).toBeGreaterThan(-1);
    expect(html.indexOf('>In progress</span>')).toBeLessThan(html.indexOf('aria-label="Model: sonnet"'));
  });

  it('orders the chips model, estimate, effort and shows the tier meter on the model chip', () => {
    const measuredAt = '2026-10-09T11:55:00.000Z';
    const html = row(
      subtask({
        model: 'sonnet',
        estimate: 'S',
        effort: { seconds: 754, measuredAt, agentId: null },
      } as Partial<Subtask>),
    );
    const model = html.indexOf('aria-label="Model: sonnet"');
    const est = html.indexOf('est ');
    const effort = html.indexOf('aria-label="Effort:');
    expect(model).toBeGreaterThan(-1);
    expect(est).toBeGreaterThan(model);
    expect(effort).toBeGreaterThan(est);
    const modelChip = html.slice(html.lastIndexOf('<span', model), html.indexOf('</span>', model));
    expect(modelChip).toContain('<rect');
    expect(modelChip).toContain('font-mono');
  });

  it('says "ran on <tier>" in amber only when the measured tier differs from the planned one', () => {
    const measuredAt = '2026-10-09T11:55:00.000Z';
    const other = row(
      subtask({
        model: 'sonnet',
        effort: { seconds: 754, model: 'claude-opus-4-8', measuredAt, agentId: null },
      } as Partial<Subtask>),
    );
    expect(other).toContain('ran on opus');
    expect(other).toContain('text-amber');
    const same = row(
      subtask({
        model: 'sonnet',
        effort: { seconds: 754, model: 'claude-sonnet-4-6', measuredAt, agentId: null },
      } as Partial<Subtask>),
    );
    expect(same).not.toContain('ran on');
  });

  it('wraps the chips below the title on a narrow page instead of squeezing it', () => {
    const html = row(subtask({ status: 'in_progress', model: 'sonnet' }));
    expect(html).toContain('<div class="flex flex-wrap items-center gap-2.5 px-4 py-2.5">');
    expect(html).toContain('<div class="min-w-0 flex-1 basis-40">');
    expect(html).toMatch(
      /<div class="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2.5"><span[^>]*>.*In progress/,
    );
  });

  it('disables the checkbox when read-only', () => {
    expect(row(subtask(), true)).toMatch(/<input type="checkbox"[^>]*disabled=""/);
  });
});
