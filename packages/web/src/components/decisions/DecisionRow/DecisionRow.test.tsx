import { describe, expect, it } from 'vitest';
import { testDecision as dec } from '@/test/decisions';
import { renderStatic } from '@/test/renderStatic';
import { DecisionRow } from './DecisionRow';

const NOW = Date.parse('2026-10-09T12:00:00.000Z');
const noop = { onAccept: () => {}, onReject: () => {}, onEdit: () => {}, onSupersede: () => {} };

describe('DecisionRow', () => {
  it('offers Accept / Reject on a proposal and links its task', () => {
    const html = renderStatic(
      <ul>
        <DecisionRow decision={dec(2, 'proposed', { taskId: 't1', taskTitle: 'Pick a DB', agentName: 'alice' })} now={NOW} actions={noop} />
      </ul>,
    );
    expect(html).toContain('id="adr-2"');
    expect(html).toContain('ADR-2');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('aria-controls'); // the body region only exists while expanded
    expect(html).toContain('>proposed</span>');
    expect(html).toContain('What we do in two lines');
    expect(html).toContain('alice');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Pick a DB');
    expect(html).toContain('>Accept</button>');
    expect(html).toContain('>Reject</button>');
    expect(html).not.toContain('>Supersede</button>');
    expect(html).toContain('>Edit</button>');
  });

  it('names the user of a decision written in the UI', () => {
    const html = renderStatic(
      <ul>
        <DecisionRow decision={dec(4, 'accepted', { userId: 'u1', userName: 'Karol' })} now={NOW} actions={noop} />
      </ul>,
    );
    expect(html).toContain('Karol · ');
    expect(html).not.toContain('You · ');
  });

  it('offers Supersede on an accepted decision, hides the task on its own page and every action read-only', () => {
    const accepted = dec(3, 'accepted', { taskId: 't1', taskTitle: 'Pick a DB', decidedAt: '2026-10-09T11:30:00.000Z' });
    const html = renderStatic(
      <ul>
        <DecisionRow decision={accepted} now={NOW} showTask={false} actions={noop} />
      </ul>,
    );
    expect(html).toContain('>Supersede</button>');
    expect(html).not.toContain('>Accept</button>');
    // Accepted decisions are locked: no Edit, a hint instead.
    expect(html).not.toContain('>Edit</button>');
    expect(html).toContain('supersede to change');
    expect(html).toContain('decided');
    expect(html).not.toContain('Pick a DB');
    const ro = renderStatic(
      <ul>
        <DecisionRow decision={accepted} now={NOW} readOnly actions={noop} />
      </ul>,
    );
    expect(ro).not.toContain('>Supersede</button>');
    expect(ro).not.toContain('>Edit</button>');
  });

  it('shows no actions but Edit on rejected and superseded decisions', () => {
    for (const status of ['rejected', 'superseded'] as const) {
      const html = renderStatic(
        <ul>
          <DecisionRow decision={dec(4, status)} now={NOW} actions={noop} />
        </ul>,
      );
      expect(html).toContain(`>${status}</span>`);
      expect(html).not.toMatch(/>(Accept|Reject|Supersede)<\/button>/);
      expect(html).toContain('>Edit</button>');
    }
  });

  it('words the supersession of a rejected proposal as a past proposal, not "would supersede"', () => {
    const html = renderStatic(
      <ul>
        <DecisionRow decision={dec(4, 'rejected', { supersedesNumber: 2 })} now={NOW} actions={noop} />
      </ul>,
    );
    expect(html).toContain('proposed to supersede ADR-2');
    expect(html).not.toContain('would supersede');
  });
});

describe('DecisionRow chips', () => {
  const row = (status: 'proposed' | 'accepted' | 'rejected' | 'superseded') =>
    renderStatic(
      <ul>
        <DecisionRow decision={dec(4, status)} now={NOW} actions={noop} />
      </ul>,
    );

  it('shows ADR-n as a Data ring', () => {
    expect(row('proposed')).toMatch(/font-mono[^>]*>ADR-4<\/span>/);
  });

  it('proposed / rejected get a dot, accepted a check icon, superseded is muted', () => {
    expect(row('accepted')).toContain('<svg');
    expect(row('accepted')).not.toContain('size-1.5');
    expect(row('rejected')).toContain('size-1.5');
    expect(row('superseded')).toContain('text-muted');
  });
});
