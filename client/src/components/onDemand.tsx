import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

// Keep the surrounding page interactive. A nested Suspense boundary can delay
// revealing an already downloaded editor or chart after the route fallback.
export function onDemand<P extends object>(load: () => Promise<ComponentType<P>>, fallback: ReactNode) {
  type Result = { Component: ComponentType<P> } | { error: unknown };
  let loaded: Result | undefined;
  let pending: Promise<Result> | undefined;

  function preload() {
    return pending ??= load().then(
      Component => loaded = { Component },
      error => { pending = undefined; return { error }; },
    );
  }

  function OnDemand(props: P) {
    const [result, setResult] = useState(loaded);
    useEffect(() => {
      if (result) return;
      let mounted = true;
      void preload().then(next => { if (mounted) setResult(next); });
      return () => { mounted = false; };
    }, [result]);
    if (!result) return fallback;
    if ('error' in result) throw result.error;
    return <result.Component {...props} />;
  }

  return Object.assign(OnDemand, { preload });
}
