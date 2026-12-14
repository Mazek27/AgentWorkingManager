import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ErrorBoundary } from './ErrorBoundary';

describe('ErrorBoundary', () => {
  it('renders its children while nothing failed', () => {
    expect(renderStatic(<ErrorBoundary>fine</ErrorBoundary>)).toContain('fine');
  });

  it('switches to the failed state on an error', () => {
    expect(ErrorBoundary.getDerivedStateFromError()).toEqual({ failed: true });
  });

  it('renders the reload prompt in the failed state', () => {
    const b = new ErrorBoundary({ children: 'x' });
    b.state = { failed: true };
    const html = renderStatic(<>{b.render()}</>);
    expect(html).toContain('Something went wrong');
    expect(html).toContain('Reload');
  });
});
