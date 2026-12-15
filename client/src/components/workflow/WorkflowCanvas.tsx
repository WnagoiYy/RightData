import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { App, Button, Dropdown, Empty, Input, Tooltip } from 'antd';
import { CommentOutlined, DeleteOutlined, DownloadOutlined, LayoutOutlined, MenuFoldOutlined, MenuUnfoldOutlined, SearchOutlined } from '@ant-design/icons';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
  Controls,
  Handle,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  getNodesBounds,
  type Connection,
  type Edge,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';

import '@xyflow/react/dist/style.css';
import './workflow.css';
import { useEventCallback } from '../../lib/use-event-callback';
import type { WorkflowNode, WorkflowNodeDefinition } from '../../lib/workflow';
import { saveLocalFile, errorMessage } from '../../lib/api';
export type { WorkflowNode, WorkflowNodeData, WorkflowNodeDefinition } from '../../lib/workflow';

export type WorkflowCanvasProps = {
  nodes: WorkflowNode[];
  edges: Edge[];
  definitions: WorkflowNodeDefinition[];
  selectedNodeId?: string;
  onNodesChange: (changes: Parameters<NonNullable<React.ComponentProps<typeof ReactFlow>['onNodesChange']>>[0]) => void;
  onEdgesChange: (changes: Parameters<NonNullable<React.ComponentProps<typeof ReactFlow>['onEdgesChange']>>[0]) => void;
  onConnect: (connection: Connection) => void;
  onSelectNode: (node?: WorkflowNode) => void;
  onDeleteNodes: (nodes: WorkflowNode[]) => void;
  onAddNode: (type: string) => void;
  onInsertNode?: (edgeId: string, kind: string) => void;
  insertOptions?: (edge: Pick<Edge, 'source' | 'target'>) => WorkflowNodeDefinition[];
  showProperties?: number;
  isNodeDeletable?: (node: WorkflowNode) => boolean;
  onOrganize?: () => void;
  isValidConnection?: React.ComponentProps<typeof ReactFlow>['isValidConnection'];
  renderProperties: (node: WorkflowNode) => ReactNode;
  renderEmptyProperties?: ReactNode;
  canWrite?: boolean;
};

const edgeDefaults = { type: 'workflow', style: { stroke: '#99afce', strokeWidth: 2 } };
type InsertProps = Pick<WorkflowCanvasProps, 'onInsertNode' | 'insertOptions'>;
const InsertContext = createContext<InsertProps>({});

function WorkflowEdge(props: EdgeProps) {
  const { onInsertNode, insertOptions } = useContext(InsertContext);
  const options = onInsertNode && insertOptions?.(props);
  return <WorkflowEdgeView {...props} options={options} onInsertNode={onInsertNode} />;
}

const WorkflowEdgeView = memo(function WorkflowEdgeView({
  onInsertNode, options, ...props
}: EdgeProps & Pick<InsertProps, 'onInsertNode'> & { options?: WorkflowNodeDefinition[] }) {
  const [path, x, y] = getBezierPath(props);
  return <>
    <BaseEdge id={props.id} path={path} style={props.style} markerEnd={props.markerEnd} interactionWidth={20} />
    {onInsertNode && options && options.length > 0 && <EdgeLabelRenderer>
      <InsertButton edgeId={props.id} x={x} y={y} options={options} onInsertNode={onInsertNode} />
    </EdgeLabelRenderer>}
  </>;
});

// Most connections are never edited. Mount the menu and its popup listeners
// on first use, then keep the trigger mounted for focus restoration.
const InsertButton = memo(function InsertButton({ edgeId, x, y, options, onInsertNode }: {
  edgeId: string;
  x: number;
  y: number;
  options: WorkflowNodeDefinition[];
  onInsertNode: NonNullable<InsertProps['onInsertNode']>;
}) {
  const [open, setOpen] = useState<boolean>();
  const button = <button type="button" className="workflow-edge-insert nodrag nopan"
    style={{ transform: 'translate(-50%, -50%) translate(' + x + 'px,' + y + 'px)' }}
    aria-label="插入节点" title="插入节点" aria-haspopup="menu" aria-expanded={!!open}
    onClick={event => { event.stopPropagation(); if (open === undefined) setOpen(true); }} />;
  if (open === undefined) return button;
  return <Dropdown open={open} autoFocus trigger={['click']} onOpenChange={setOpen} menu={{
    items: options.map(item => ({ key: item.type, icon: item.icon, label: item.label })),
    onClick: ({ key }) => { setOpen(false); onInsertNode(edgeId, key); },
  }}>{button}</Dropdown>;
});

const edgeTypes = { workflow: WorkflowEdge };
const fitOptions = { padding: 0.13, minZoom: 0.28, maxZoom: 1.2 };
const connectionStyle = { stroke: '#2f6df6', strokeWidth: 2.2 };

const WorkflowNodeView = memo(function WorkflowNodeView({ data, selected, definitions }: Pick<NodeProps<WorkflowNode>, 'data' | 'selected'> & { definitions: WorkflowNodeDefinition[] }) {
  const definition = definitions.find(item => item.type === data.kind);
  const label = data.label || definition?.label || data.kind;
  const summary = data.summary || definition?.description || '未配置';

  return (
    <div className={`workflow-node-card${selected ? ' is-selected' : ''}${data.kind === 'comment' ? ' workflow-comment-card' : ''}`} style={{ '--workflow-node-accent': definition?.accent || '#4978e8' } as React.CSSProperties}>
      {data.kind !== 'start' && data.kind !== 'comment' && <Handle type="target" position={Position.Left} className="workflow-handle workflow-handle-target" />}
      <div className="workflow-node-header">
        <span className="workflow-node-icon">{definition?.icon}</span>
        <span className="workflow-node-label" title={label}>{label}</span>
        {typeof data.statusLabel === 'string' && <span className="workflow-node-status">{data.statusLabel}</span>}
      </div>
      <div className="workflow-node-summary" title={summary}>{data.kind === 'comment' ? String(data.config?.text || '') : summary}</div>
      {data.kind !== 'end' && data.kind !== 'comment' && <Handle type="source" position={Position.Right} className="workflow-handle workflow-handle-source" />}
    </div>
  );
});

function WorkflowCanvasInner({
  nodes,
  edges,
  definitions,
  selectedNodeId,
  onNodesChange,
  onEdgesChange,
  onConnect,
  onSelectNode,
  onDeleteNodes,
  onAddNode,
  onInsertNode,
  insertOptions,
  showProperties,
  isValidConnection,
  renderProperties,
  renderEmptyProperties,
  canWrite = true,
  isNodeDeletable = () => true,
  onOrganize,
}: WorkflowCanvasProps) {
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [propertiesOpen, setPropertiesOpen] = useState(true);
  const [query, setQuery] = useState('');
  const [exporting, setExporting] = useState(false);
  const { notification } = App.useApp();
  const { getNodes, fitView } = useReactFlow();
  const viewportRef = useRef<HTMLElement>(null);
  const lastNodeCount = useRef(nodes.length);
  useEffect(() => {
    const added = nodes.length > lastNodeCount.current;
    lastNodeCount.current = nodes.length;
    if (!added) return;
    const frame = requestAnimationFrame(() => void fitView({ ...fitOptions, duration: 180 }));
    return () => cancelAnimationFrame(frame);
  }, [nodes.length, fitView]);
  const insertion = useMemo(() => ({ onInsertNode: canWrite ? onInsertNode : undefined, insertOptions }), [canWrite, onInsertNode, insertOptions]);
  useEffect(() => { if (showProperties) setPropertiesOpen(true); }, [showProperties]);
  const selectedNode = nodes.find(node => node.id === selectedNodeId);
  // React Flow uses object identity to update only the nodes that changed.
  const flowNodes = useMemo(() => nodes.map(node => {
    const deletable = canWrite && isNodeDeletable(node);
    return (node.deletable ?? true) === deletable ? node : { ...node, deletable };
  }), [nodes, canWrite, isNodeDeletable]);
  const groupedDefinitions = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const filtered = definitions.filter(item => item.palette !== false && (!normalized || `${item.label} ${item.category} ${item.description}`.toLowerCase().includes(normalized)));
    return filtered.reduce<Record<string, WorkflowNodeDefinition[]>>((groups, item) => {
      (groups[item.category] ||= []).push(item);
      return groups;
    }, {});
  }, [definitions, query]);
  const nodeColor = useCallback((node: { data: Record<string, unknown> }) =>
    definitions.find(item => item.type === node.data.kind)?.accent || '#a8b8d4', [definitions]);
  const nodeTypes = useMemo<NodeTypes>(() => ({
    workflow: ({ data, selected }: NodeProps<WorkflowNode>) => <WorkflowNodeView data={data} selected={selected} definitions={definitions} />,
  }), [definitions]);
  // React Flow passes this listener to every node wrapper.
  const selectNode = useEventCallback((_: React.MouseEvent, node: WorkflowNode) => {
    onSelectNode(node);
    setPropertiesOpen(true);
  });
  const exportImage = async () => {
    const target = viewportRef.current?.querySelector('.react-flow__viewport') as HTMLElement | null;
    if (!target || exporting) return;
    setExporting(true);
    notification.open({ key: 'workflow-image', title: '正在导出图片', duration: 0 });
    try {
      const { toPng } = await import('html-to-image');
      const bounds = getNodesBounds(getNodes());
      const width = Math.max(320, Math.ceil(bounds.width + 80));
      const height = Math.max(200, Math.ceil(bounds.height + 80));
      const url = await toPng(target, { width, height, filter: element => !element.classList?.contains('workflow-edge-insert'), backgroundColor: '#f4f8fd', pixelRatio: Math.min(2, 8192 / Math.max(width, height)),
        style: { width: `${width}px`, height: `${height}px`, transform: `translate(${40 - bounds.x}px, ${40 - bounds.y}px)` } });
      const bytes = Uint8Array.from(atob(url.split(',')[1]), char => char.charCodeAt(0));
      await saveLocalFile(`流程-${new Date().toISOString().slice(0, 10)}.png`, bytes);
      notification.success({ key: 'workflow-image', title: '图片已保存' });
    } catch (error) {
      if ((error as { code?: string }).code === 'canceled') notification.info({ key: 'workflow-image', title: '已取消保存' });
      else notification.error({ key: 'workflow-image', title: '图片导出失败', description: errorMessage(error) });
    } finally { setExporting(false); }
  };

  return (
    <div className={`workflow-canvas-shell${libraryOpen ? ' library-open' : ''}${propertiesOpen ? ' properties-open' : ''}`}>
      {libraryOpen && (
        <aside className="workflow-node-library" aria-label="节点库">
          <div className="workflow-panel-heading">
            <div>
              <strong>节点库</strong>
            </div>
            <Tooltip title="收起节点库">
              <Button type="text" size="small" aria-label="收起节点库" icon={<MenuFoldOutlined />} onClick={() => setLibraryOpen(false)} />
            </Tooltip>
          </div>
          <div className="workflow-library-search">
            <SearchOutlined />
            <Input aria-label="搜索节点" variant="borderless" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索节点、数据源、脚本" />
          </div>
          <div className="workflow-library-list">
            {Object.keys(groupedDefinitions).length ? Object.entries(groupedDefinitions).map(([category, items]) => (
              <section key={category} className="workflow-library-group">
                <div className="workflow-library-group-title">{category}</div>
                {items.map(item => (
                  <button
                    key={item.type}
                    type="button"
                    aria-label={item.label}
                    className="workflow-library-item"
                    disabled={!canWrite}
                    onClick={() => {
                      onAddNode(item.type);
                      setPropertiesOpen(true);
                      if ((viewportRef.current?.parentElement?.clientWidth ?? 0) < 900) setLibraryOpen(false);
                    }}
                    title={item.description}
                  >
                    <span className="workflow-library-icon" style={{ background: item.accent }}>{item.icon}</span>
                    <span>{item.label}</span>
                  </button>
                ))}
              </section>
            )) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的节点" />}
          </div>
        </aside>
      )}

      <section className="workflow-canvas-viewport" aria-label="流程画布" ref={viewportRef}>
        {!libraryOpen && (
          <Button aria-label="节点库" className="workflow-floating-toggle workflow-library-toggle" type="default" size="small" icon={<MenuUnfoldOutlined />} onClick={() => setLibraryOpen(true)}>
            节点库
          </Button>
        )}
        <InsertContext.Provider value={insertion}>
        <ReactFlow
          nodes={flowNodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeClick={selectNode}
          onPaneClick={() => onSelectNode(undefined)}
          onNodesDelete={deleted => onDeleteNodes((deleted as WorkflowNode[]).filter(isNodeDeletable))}
          isValidConnection={isValidConnection}
          deleteKeyCode={canWrite ? 'Delete' : null}
          nodesDraggable={canWrite}
          nodesConnectable={canWrite}
          fitView
          fitViewOptions={fitOptions}
          minZoom={0.28}
          maxZoom={1.5}
          defaultEdgeOptions={edgeDefaults}
          connectionLineStyle={connectionStyle}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1.1} color="#cbd7e8" />
          <Controls position="bottom-right" showInteractive={false} />
          <MiniMap
            position="bottom-left"
            pannable
            zoomable
            nodeColor={nodeColor}
            maskColor="rgba(244, 248, 253, .78)"
          />
          <Panel position="top-left" className="workflow-viewport-toolbar">
            <span>{nodes.length} 个节点 · {edges.length} 条连线</span>
          </Panel>
          <Panel position="top-right" className="workflow-dify-toolbar">
            <Tooltip title="添加注释"><Button aria-label="添加注释" icon={<CommentOutlined />} disabled={!canWrite} onClick={() => onAddNode('comment')} /></Tooltip>
            <Tooltip title="整理节点"><Button aria-label="整理节点" icon={<LayoutOutlined />} disabled={!canWrite || !onOrganize} onClick={() => { onOrganize?.(); requestAnimationFrame(() => void fitView({ padding: .2 })); }} /></Tooltip>
            <Tooltip title="导出图片"><Button aria-label="导出图片" loading={exporting} icon={<DownloadOutlined />} onClick={() => void exportImage()} /></Tooltip>
          </Panel>
        </ReactFlow>
        </InsertContext.Provider>
      </section>

      {propertiesOpen ? (
        <aside className="workflow-properties" aria-label="节点配置">
          <div className="workflow-properties-heading">
            <div>
              <strong>{selectedNode ? (selectedNode.data.label || definitions.find(item => item.type === selectedNode.data.kind)?.label || '节点配置') : '流程设置'}</strong>
            </div>
            <Tooltip title="收起配置面板">
              <Button type="text" size="small" aria-label="收起配置面板" icon={<MenuFoldOutlined />} onClick={() => setPropertiesOpen(false)} />
            </Tooltip>
          </div>
          <div className="workflow-properties-body" key={selectedNodeId ?? "settings"}>
            {selectedNode ? renderProperties(selectedNode) : renderEmptyProperties || <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择节点开始配置" />}
          </div>
        </aside>
      ) : (
        <Button className="workflow-floating-toggle workflow-properties-toggle" type="default" size="small" icon={<MenuUnfoldOutlined />} onClick={() => setPropertiesOpen(true)}>
          配置
        </Button>
      )}
    </div>
  );
}

export default function WorkflowCanvas(props: WorkflowCanvasProps) {
  return (
    <ReactFlowProvider>
      <WorkflowCanvasInner {...props} />
    </ReactFlowProvider>
  );
}

export function WorkflowDeleteButton({ onClick, disabled = false }: { onClick: () => void; disabled?: boolean }) {
  return <Button type="text" danger aria-label="删除节点" title="删除节点" disabled={disabled} icon={<DeleteOutlined />} onClick={onClick} />;
}
