import { useCallback, useLayoutEffect, useRef } from 'react';

// For event handlers passed to memoized controls. Read the latest committed
// form or canvas state without invalidating every control on each keystroke.
export function useEventCallback<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; }, [handler]);
  return useCallback((...args: Args) => latest.current(...args), []);
}
