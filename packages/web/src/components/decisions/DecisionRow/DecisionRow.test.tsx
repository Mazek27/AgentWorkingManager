import { describe, expect, it } from 'vitest';
import { testDecision as dec } from '@/test/decisions';
import { renderStatic } from '@/test/renderStatic';
import { DecisionRow } from './DecisionRow';

const NOW = Date.parse('2026-10-09T12:00:00.000Z');
const noop = { onAccept: () => {}, onReject: () => {}, onEdit: () => {}, onSupersede: () => {}, onVote: () => {} };

describe('DecisionRow', () => {
  it('offers Accept / Reject on a proposal and links its task', () => {
    const html = renderStatic(
      <ul>
        <DecisionRow
          decision={dec(2, 'proposed', { taskId: 't1', taskTitle: 'Pick a DB', agentName: 'alice' })}
          now={NOW}
          actions={noop}
        />
      </ul>,
    );
    expect(html).toContain('id="adr-2"');
    expect(html).toContain('ADR-2');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('aria-controls'); // the body region only exists while expanded
    expect(html).toContain('>proposed</span>');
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
    expect(html).toContain('proposed by Karol · ');
    expect(html).not.toContain('proposed by You · ');
  });

  it('offers Supersede on an accepted decision, hides the task on its own page and every action read-only', () => {
    const accepted = dec(3, 'accepted', {
      taskId: 't1',
      taskTitle: 'Pick a DB',
      decidedAt: '2026-10-09T11:30:00.000Z',
    });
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

  it('shows the vote chip, the vote needed alert and For / Against toggles on a proposal', () => {
    const html = renderStatic(
      <ul>
        <DecisionRow
          decision={dec(2, 'proposed', { votes: { for: 3, against: 1, mine: 'for' } })}
          now={NOW}
          actions={noop}
        />
      </ul>,
    );
    expect(html).toContain('3 / 1');
    expect(html).not.toContain('vote needed');
    expect(html).toContain('>For</button>');
    expect(html).toContain('>Against</button>');
    expect(html).toContain('aria-pressed="true"');
    // The chip opens the voters popover; the toggles are ghost buttons.
    expect(html).toContain('aria-label="Show voters: 3 for · 1 against"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toMatch(
      /<button type="button" class="[^"]*aria-pressed:font-semibold[^"]*" aria-pressed="true">For<\/button>/,
    );
    expect(html).toMatch(
      /class="[^"]*aria-pressed:bg-green-chip[^"]*aria-pressed:text-green-text[^"]*" aria-pressed="true">For</,
    );
    expect(html).toMatch(
      /class="[^"]*aria-pressed:bg-red-bg[^"]*aria-pressed:text-red-text[^"]*" aria-pressed="false">Against</,
    );
    expect(html).not.toMatch(/border-line-input[^"]*" aria-pressed/);
    const needed = renderStatic(
      <ul>
        <DecisionRow decision={dec(2, 'proposed')} now={NOW} actions={noop} />
      </ul>,
    );
    expect(needed).toContain('vote needed');
    expect(needed).toContain('0 / 0');
    expect(needed).not.toContain('aria-pressed="true"');
  });

  it('keeps decided rows quiet without votes and hides the controls read-only', () => {
    const accepted = renderStatic(
      <ul>
        <DecisionRow decision={dec(2, 'accepted')} now={NOW} actions={noop} />
      </ul>,
    );
    expect(accepted).not.toContain('0 / 0');
    expect(accepted).not.toContain('>For</button>');
    const ro = renderStatic(
      <ul>
        <DecisionRow
          decision={dec(2, 'proposed', { votes: { for: 1, against: 2, mine: null } })}
          now={NOW}
          actions={noop}
          readOnly
        />
      </ul>,
    );
    expect(ro).toContain('1 / 2');
    expect(ro).not.toContain('vote needed');
    expect(ro).not.toContain('>For</button>');
  });
});
