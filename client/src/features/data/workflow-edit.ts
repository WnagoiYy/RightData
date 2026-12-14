import type { CollectorEdge, CollectorNode, CollectorNodeKind } from '../../lib/collector';
import { organizeWorkflow } from '../../lib/workflow';

export const sourceKinds: CollectorNodeKind[] = ['source', 'system-source', 'spreadsheet-source', 'text-source', 'json-source', 'sql', 'python'];
export const outputKinds: CollectorNodeKind[] = ['write', 'excel-write', 'excel'];
export const isRowSink = (kind: unknown) => kind === 'write' || kind === 'excel-write';

export function pythonRows(parentId: string) {
  return {
    inputs: [{ name: 'rows', source: '{{' + parentId + '.rows}}', type: 'Array' }],
    outputs: [{ name: 'rows', type: 'Array' }],
    script: 'def main(rows):\n    return {"rows": rows}\n',
  };
}

export function pythonDownload(url = '', jsonPath = '') {
  return {
    inputs: [{ name: 'url', source: url, type: 'String' }, { name: 'json_path', source: jsonPath, type: 'String' }],
    outputs: [{ name: 'rows', type: 'Array' }],
    script: `import json
from urllib.request import urlopen


def main(url, json_path=""):
    if not url.startswith(("https://", "http://")):
        raise ValueError("请填写 HTTP 或 HTTPS 下载地址")
    with urlopen(url, timeout=30) as response:
        data = json.load(response)
    for key in str(json_path or "").split("."):
        if not key:
            continue
        if not isinstance(data, dict) or key not in data:
            raise ValueError("响应中没有字段 " + key)
        data = data[key]
    rows = data if isinstance(data, list) else [data]
    if not all(isinstance(row, dict) for row in rows):
        raise ValueError("请从响应中选取对象数组")
    return {"rows": rows}
`,
  };
}

// Keep the target edge in its original slot. A merge uses this order to concatenate rows.
export function insertOnEdge(nodes: CollectorNode[], edges: CollectorEdge[], edgeId: string, node: CollectorNode) {
  const index = edges.findIndex(edge => edge.id === edgeId);
  if (index === -1 || nodes.some(item => item.id === node.id)) throw new Error('连线已变化，请重新选择');
  const edge = edges[index];
  const next = edges.slice();
  next.splice(index, 1,
    { id: 'in-' + node.id, source: edge.source, sourceHandle: edge.sourceHandle, target: node.id },
    { id: 'out-' + node.id, source: node.id, target: edge.target, targetHandle: edge.targetHandle },
  );
  const from = nodes.find(n => n.id === edge.source);
  const to = nodes.find(n => n.id === edge.target);
  if (!from || !to) throw new Error('连线指向不存在的节点');
  const at = { x: from.position.x + 290, y: from.position.y };
  const moved = nodes.map(n => n.position.x > from.position.x && n.data.kind !== 'comment'
    ? { ...n, position: { ...n.position, x: n.position.x + 290 } } : n);
  const result = [...moved, { ...node, position: at }];
  return { nodes: to.position.x > from.position.x ? result : organizeWorkflow(result, next), edges: next };
}

export function isStarterFlow(nodes: CollectorNode[], edges: CollectorEdge[]) {
  return nodes.length === 4 && edges.length === 3
    && ['start','source','write','end'].every((kind, i) => {
      const node = nodes[i];
      return node.data.kind === kind && node.data.label === ['开始','集市数据源','写入数据库','结束'][i]
        && !Object.keys(node.data.config ?? {}).length
        && (!i || edges.some(edge => edge.source === nodes[i-1].id && edge.target === node.id));
    });
}

export function suggestedSlot(nodes: CollectorNode[], edges: CollectorEdge[], kind: CollectorNodeKind) {
  const role = sourceKinds.includes(kind) ? 'source' : outputKinds.includes(kind) ? 'write' : undefined;
  if (!role || role === kind) return;
  const candidates = nodes.filter(node => node.data.kind === role);
  if (candidates.length !== 1) return;
  const [slot] = candidates;
  if (Object.keys(slot.data.config ?? {}).length || slot.data.label !== (role === 'source' ? '集市数据源' : '写入数据库')) return;
  const boundary = nodes.find(node => node.data.kind === (role === 'source' ? 'start' : 'end'));
  if (!boundary) return;
  if (edges.some(edge => role === 'source' ? edge.source === boundary.id && edge.target === slot.id
    : edge.source === slot.id && edge.target === boundary.id)) return slot;
}
