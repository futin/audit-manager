import { Component, type ReactNode } from 'react';

type Props = { resetKey: string; children: ReactNode };
type State = { error: Error | null; resetKey: string };

/**
 * Contains a render throw to the page it wraps: without it React 18 unmounts the whole root, rail included. The shell wraps the view switch inside
 * `<main>` with the current route as `resetKey`, so navigating anywhere else clears the fallback without remounting the view on every route change.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  render() {
    if (this.state.error) {
      return (
        <p className="api-error" role="alert">
          This page could not be drawn: {this.state.error.message}
        </p>
      );
    }
    return this.props.children;
  }
}
