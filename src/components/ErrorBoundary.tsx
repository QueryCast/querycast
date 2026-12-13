import { Component, type ReactNode } from "react";

type Props = {
  /** A change to any of these clears a caught error, so fixing the cause recovers without a reload. */
  resetKeys?: readonly unknown[];
  fallback: (retry: () => void) => ReactNode;
  children: ReactNode;
};

type State = { failed: boolean };

function changed(a: readonly unknown[] = [], b: readonly unknown[] = []) {
  return a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
}

// React logs every caught error to the console itself, so this only swaps in the fallback.
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidUpdate(prevProps: Props, prevState: State) {
    // Only reset an error that was already showing: one thrown by the render that changed the keys stays caught.
    if (this.state.failed && prevState.failed && changed(prevProps.resetKeys, this.props.resetKeys)) {
      // oxlint-disable-next-line react/no-did-update-set-state -- resetting in getDerivedStateFromProps would retry the failed render and pass its error up to the next boundary
      this.setState({ failed: false });
    }
  }

  retry = () => this.setState({ failed: false });

  render() {
    return this.state.failed ? this.props.fallback(this.retry) : this.props.children;
  }
}
