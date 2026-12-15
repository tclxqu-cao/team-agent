import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";

/** Delay browser-only panes until the console has hydrated. */
export default function dynamic<P extends object>(load: () => Promise<{ default: ComponentType<P> }>, options?: { ssr?: boolean; loading?: () => ReactNode }): ComponentType<P> {
  const Component = lazy(load) as unknown as ComponentType<P>;
  return function LazyConsoleComponent(props: P) {
    const [ready, setReady] = useState(false);
    useEffect(() => setReady(true), []);
    if (!ready) return options?.loading?.() ?? null;
    return <Suspense fallback={options?.loading?.() ?? null}><Component {...props} /></Suspense>;
  };
}
