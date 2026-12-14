import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';

export type PageAction = {
  snapshot(): Record<string, unknown>;
  fingerprint?(): string;
  apply?(name: string, args: unknown, runId?: string): Record<string, unknown> | Promise<Record<string, unknown>>;
};

const AgentPages = createContext<React.RefObject<Map<string, PageAction>> | null>(null);

export function AgentPageProvider({ children }: { children: ReactNode }) {
  const pages = useRef(new Map<string, PageAction>());
  return <AgentPages.Provider value={pages}>{children}</AgentPages.Provider>;
}

export function useAgentPages() {
  return useContext(AgentPages);
}

export function useAgentPage(route: string, action: PageAction | undefined) {
  const pages = useAgentPages();
  const current = useRef(action);
  useLayoutEffect(() => { current.current = action; }, [action]);
  const enabled = !!action;
  useLayoutEffect(() => {
    if (!pages || !enabled) return;
    const entry: PageAction = {
      snapshot: () => current.current?.snapshot() ?? {},
      fingerprint: () => current.current?.fingerprint?.() ?? JSON.stringify(current.current?.snapshot() ?? {}),
      apply: (name, args, runId) => current.current?.apply?.(name, args, runId) ?? { ok: false, message: '当前页面不可操作' },
    };
    pages.current.set(route, entry);
    return () => { if (pages.current.get(route) === entry) pages.current.delete(route); };
  }, [pages, route, enabled]);
}
