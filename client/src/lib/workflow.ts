import type { ReactNode } from 'react';
import type { Edge, Node } from '@xyflow/react';

export type WorkflowNodeData = {
  kind: string;
  label?: string;
  summary?: string;
  config?: Record<string, unknown>;
  [key: string]: unknown;
};

export type WorkflowNode = Node<WorkflowNodeData>;

export type WorkflowNodeDefinition = {
  type: string;
  label: string;
  category: string;
  description: string;
  accent: string;
  icon: ReactNode;
};

export type WorkflowGraph = {
  version: number;
  nodes: WorkflowNode[];
  edges: Edge[];
};

export function hasWorkflowCycle(nodes: Array<{ id: string }>, edges: Array<{ source: string; target: string }>) {
  const next = new Map(nodes.map(node => [node.id, [] as string[]]));
  edges.forEach(edge => next.get(edge.source)?.push(edge.target));
  const seen = new Set<string>();
  const stack = new Set<string>();
  const visit = (id: string): boolean => {
    if (stack.has(id)) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    stack.add(id);
    const cycle = (next.get(id) || []).some(visit);
    stack.delete(id);
    return cycle;
  };
  return nodes.some(node => visit(node.id));
}
