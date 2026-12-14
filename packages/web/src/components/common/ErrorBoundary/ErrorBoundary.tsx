import { Component, type ReactNode } from 'react';
import { EmptyState } from '@/components/common/EmptyState';
import { Button } from '@/components/ui/Button';

/** Catches a render exception or a failed lazy chunk below it, so the app shows a reload prompt instead of a blank page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('UI error caught by ErrorBoundary', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <EmptyState title="Something went wrong" description="This page failed to load. Reloading usually fixes it.">
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </EmptyState>
    );
  }
}
