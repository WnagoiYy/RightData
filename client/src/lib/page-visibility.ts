import { createContext, useContext, useSyncExternalStore } from 'react';

export const ActivePage = createContext(true);

function subscribe(listener: () => void) {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

const isVisible = () => !document.hidden;

export function usePageVisible() {
  const active = useContext(ActivePage);
  const visible = useSyncExternalStore(subscribe, isVisible);
  return active && visible;
}
