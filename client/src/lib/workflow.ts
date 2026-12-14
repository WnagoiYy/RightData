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
  palette?: boolean;
};

export type WorkflowGraph = {
  version: number;
  nodes: WorkflowNode[];
  edges: Edge[];
};

type Link = Pick<Edge, 'source' | 'target'>;

export function upstreamNodeIds(id: string, edges: Link[]) {
  const parents = new Map<string, string[]>();
  for (const { source, target } of edges) {
    const list = parents.get(target);
    if (list) list.push(source);
    else parents.set(target, [source]);
  }
  const upstream = new Set([id]);
  for (const target of upstream) {
    for (const source of parents.get(target) ?? []) upstream.add(source);
  }
  upstream.delete(id);
  return upstream;
}

function visitWorkflow(nodes: { id: string }[], edges: Link[], depth?: Map<string, number>) {
  const graph = new Map(nodes.map(node => [node.id, { incoming: 0, next: [] as string[] }]));
  for (const { source, target } of edges) {
    const from = graph.get(source), to = graph.get(target);
    if (!from || !to) continue;
    from.next.push(target);
    to.incoming++;
  }
  const queue = Array.from(graph.keys()).filter(id => !graph.get(id)!.incoming);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    for (const target of graph.get(id)!.next) {
      if (depth) depth.set(target, Math.max(depth.get(target) || 0, (depth.get(id) || 0) + 1));
      if (--graph.get(target)!.incoming === 0) queue.push(target);
    }
  }
  return queue.length === graph.size;
}

export function hasWorkflowCycle(nodes: { id: string }[], edges: Link[]) {
  return !visitWorkflow(nodes, edges);
}

export function organizeWorkflow<T extends { id: string; position: { x: number; y: number } }>(nodes: T[], edges: Link[]): T[] {
  const depth = new Map<string, number>();
  visitWorkflow(nodes, edges, depth);
  const rows = new Map<number, number>();
  return nodes.map(node => {
    const column = depth.get(node.id) || 0;
    const row = rows.get(column) || 0;
    rows.set(column, row + 1);
    return { ...node, position: { x: 60 + column * 300, y: 100 + row * 150 } };
  });
}
