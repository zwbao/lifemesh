import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Portal, PortalState } from './lib/state.ts';

const PortalContext = createContext<Portal | undefined>(undefined);

export function PortalProvider({ portal, children }: { portal: Portal; children: ReactNode }) {
  return <PortalContext.Provider value={portal}>{children}</PortalContext.Provider>;
}

export function usePortal(): { portal: Portal; state: Readonly<PortalState> } {
  const portal = useContext(PortalContext);
  if (!portal) throw new Error('PortalProvider missing');
  const state = useSyncExternalStore(portal.subscribe, () => portal.snapshot, () => portal.snapshot);
  return { portal, state };
}

/** Hash routing (`#/demands/abc`): a static single-page app has no server to rewrite URLs. */
export type Route = { page: 'onboarding' | 'demands' | 'draft' | 'demand' | 'mailbox' | 'log'; param?: string };

export function parseHash(hash: string): Route {
  const [page, param] = hash.replace(/^#\/?/, '').split('/').map((part) => decodeURIComponent(part));
  switch (page) {
    case 'demands':
    case 'draft':
    case 'demand':
    case 'mailbox':
    case 'log':
    case 'onboarding':
      return { page, ...(param ? { param } : {}) };
    default:
      return { page: 'demands' };
  }
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export const navigate = (path: string): void => {
  window.location.hash = `#/${path.replace(/^\//, '')}`;
};

export const link = (path: string): string => `#/${path.replace(/^\//, '')}`;

/** Runs an async task with loading / error state; `run` is stable per call site. */
export function useAction<Args extends unknown[], Result>(action: (...args: Args) => Promise<Result>): {
  run: (...args: Args) => Promise<Result | undefined>;
  running: boolean;
  error: string | undefined;
  clearError: () => void;
} {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const run = async (...args: Args): Promise<Result | undefined> => {
    setRunning(true);
    setError(undefined);
    try {
      return await action(...args);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return undefined;
    } finally {
      setRunning(false);
    }
  };
  return { run, running, error, clearError: () => setError(undefined) };
}

/** Loads a value whenever its inputs change. */
export function useLoaded<T>(loader: () => Promise<T>, deps: unknown[]): { value: T | undefined; error: string | undefined; loading: boolean; reload: () => void } {
  const [value, setValue] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    loader()
      .then((result) => {
        if (alive) {
          setValue(result);
          setError(undefined);
        }
      })
      .catch((caught: unknown) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { value, error, loading, reload: () => setTick((n) => n + 1) };
}
