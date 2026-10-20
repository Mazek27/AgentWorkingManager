import { describe, expect, it } from 'vitest';
import { testDecision as dec } from '@/test/decisions';
import { renderStatic } from '@/test/renderStatic';
import { DecisionForm, decisionFormTitle } from './DecisionForm';

describe('DecisionForm', () => {
  it('asks for the status of a new decision', () => {
    const html = renderStatic(<DecisionForm projectId="p1" target={{ mode: 'new' }} onDone={() => {}} />);
    expect(html).toContain('id="adr-title"');
    expect(html).toContain('id="adr-context"');
    expect(html).toContain('id="adr-decision"');
    expect(html).toContain('id="adr-consequences"');
    expect(html).toContain('id="adr-status"');
    expect(html).toContain('id="adr-task"');
    expect(html).toContain('No task');
    expect(html).toContain('Accepted (decided now)');
    expect(html).toContain('>Record decision</button>');
  });

  it('names the replaced decision when superseding and edits only the texts', () => {
    const sup = renderStatic(
      <DecisionForm projectId="p1" target={{ mode: 'supersede', decision: dec(3, 'accepted') }} onDone={() => {}} />,
    );
    expect(sup).toContain('Replaces ADR-3');
    expect(sup).toContain('>Record replacement</button>');
    const edit = renderStatic(
      <DecisionForm projectId="p1" target={{ mode: 'edit', decision: dec(3, 'accepted') }} onDone={() => {}} />,
    );
    expect(edit).not.toContain('id="adr-status"');
    expect(edit).toContain('id="adr-task"');
    expect(edit).toContain('value="Title 3"');
    expect(edit).toContain('>Save</button>');
  });

  it('titles the dialog by mode', () => {
    expect(decisionFormTitle({ mode: 'edit', decision: dec(3, 'accepted') })).toBe('Edit ADR-3');
    expect(decisionFormTitle({ mode: 'supersede', decision: dec(3, 'accepted') })).toBe('Supersede ADR-3');
    expect(decisionFormTitle({ mode: 'new' })).toBe('New decision');
  });
});
