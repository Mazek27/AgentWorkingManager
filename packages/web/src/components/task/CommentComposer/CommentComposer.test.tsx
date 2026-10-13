import { COMMENT_BODY_MAX } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { CommentComposer, canSubmitComment } from './CommentComposer';

const props = { projectId: 'p1', submitLabel: 'Comment', onSubmit: () => {} };

describe('CommentComposer', () => {
  it('renders a labelled combobox textarea and a disabled button while empty', () => {
    const html = renderStatic(<CommentComposer {...props} />);
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/<label[^>]*class="sr-only">Add a comment<\/label>/);
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Comment<\/button>/);
    expect(html).not.toContain('Cancel');
  });

  it('edit mode: starts from the text, enables Save, shows Cancel', () => {
    const html = renderStatic(<CommentComposer {...props} initial="old text" submitLabel="Save" onCancel={() => {}} />);
    expect(html).toContain('old text');
    expect(html).toMatch(/<button type="submit"[^>]*>Save<\/button>/);
    expect(html).not.toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(html).toContain('>Cancel</button>');
  });

  it('pending disables the button and shows the error', () => {
    const html = renderStatic(<CommentComposer {...props} initial="x" pending error={new Error('boom')} />);
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Saving\.\.\.<\/button>/);
    expect(html).toContain('boom');
  });

  it('counter appears near the limit; over the limit blocks sending', () => {
    const near = renderStatic(<CommentComposer {...props} initial={'a'.repeat(COMMENT_BODY_MAX * 0.9)} />);
    expect(near).toContain('/ 20,000');
    expect(renderStatic(<CommentComposer {...props} initial="short" />)).not.toContain('/ 20,000');
    expect(canSubmitComment('a'.repeat(COMMENT_BODY_MAX + 1))).toBe(false);
    expect(canSubmitComment('   ')).toBe(false);
    expect(canSubmitComment('ok')).toBe(true);
  });
});
