import { createContext, useContext, useEffect, useRef, useState } from 'react';

/** Loads data for a view, again whenever `deps` change; stale answers are dropped. */
export function useApi<T>(load: () => Promise<T>, deps: unknown[]): { data?: T; error?: string } {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    const request = { active: true };
    setState({});
    load().then(
      (data) => request.active && setState({ data }),
      (error: Error) => request.active && setState({ error: error.message }),
    );
    return () => { request.active = false; };
  }, deps);
  return state;
}

/**
 * A view that opens something inside itself (a detail, a form) captures the
 * keyboard: the app leaves every key to it, and esc calls its close instead of
 * going back. Captures stack, so esc always closes the innermost one.
 */
export const CaptureContext = createContext<{ push: (close: () => void) => () => void }>({ push: () => () => {} });

export function useCapture(close: (() => void) | undefined) {
  const { push } = useContext(CaptureContext);
  const latest = useRef(close);
  latest.current = close;
  const active = close !== undefined;
  useEffect(() => (active ? push(() => latest.current?.()) : undefined), [active]);
}

/** Pages of `size` rows; page 0 is the first rows (the newest, in newest-first lists). */
export function pageOf<T>(rows: T[], page: number, size: number) {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(page, 0), pages - 1);
  return { rows: rows.slice(current * size, (current + 1) * size), page: current, pages };
}
