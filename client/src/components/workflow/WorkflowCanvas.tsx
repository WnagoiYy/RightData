import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Empty, Input, Tooltip } from 'antd';
import { CommentOutlined, DeleteOutlined, DownloadOutlined, LayoutOutlined, MenuFoldOutlined, MenuUnfoldOutlined, SearchOutlined } from '@ant-design/icons';
import { toPng } from 'html-to-image';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Connection,
  type Edge,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';

import '@xyflow/react/dist/style.css';
import './workflow.css';
import type { WorkflowNode, WorkflowNodeData, WorkflowNodeDefinition } from '../../lib/workflow';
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
  isNodeDeletable?: (node: WorkflowNode) => boolean;
  onOrganize?: () => void;
  isValidConnection?: React.ComponentProps<typeof ReactFlow>['isValidConnection'];
  renderProperties: (node: WorkflowNode) => ReactNode;
  renderEmptyProperties?: ReactNode;
  canWrite?: boolean;
};

function WorkflowNodeView({ data, selected, definitions }: NodeProps<WorkflowNode> & { definitions: WorkflowNodeDefinition[] }) {
  const definition = definitions.find(item => item.type === data.kind);
  const label = data.label || definition?.label || data.kind;
  const summary = data.summary || definition?.description || '未配置';

  return (
    <div className={`workflow-node-card${selected ? ' is-selected' : ''}`} style={{ '--workflow-node-accent': definition?.accent || '#4978e8' } as React.CSSProperties}>
      <Handle type="target" position={Position.Left} className="workflow-handle workflow-handle-target" />
      <div className="workflow-node-header">
        <span className="workflow-node-icon">{definition?.icon}</span>
        <span className="workflow-node-label" title={label}>{label}</span>
        <span className="workflow-node-kind">{definition?.category || '节点'}</span>
      </div>
      <div className="workflow-node-summary" title={summary}>{summary}</div>
      <Handle type="source" position={Position.Right} className="workflow-handle workflow-handle-source" />
    </div>
  );
}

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
  const viewportRef = useRef<HTMLElement>(null);
  const selectedNode = nodes.find(node => node.id === selectedNodeId);
  const groupedDefinitions = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const filtered = definitions.filter(item => !normalized || `${item.label} ${item.category} ${item.description}`.toLowerCase().includes(normalized));
    return filtered.reduce<Record<string, WorkflowNodeDefinition[]>>((groups, item) => {
      (groups[item.category] ||= []).push(item);
      return groups;
    }, {});
  }, [definitions, query]);
  const nodeTypes = useMemo<NodeTypes>(() => ({
    workflow: (props: NodeProps<WorkflowNode>) => <WorkflowNodeView {...props} definitions={definitions} />,
  }), [definitions]);

  return (
    <div className={`workflow-canvas-shell${libraryOpen ? ' library-open' : ''}${propertiesOpen ? ' properties-open' : ''}`}>
      {libraryOpen && (
        <aside className="workflow-node-library" aria-label="节点库">
          <div className="workflow-panel-heading">
            <div>
              <span className="workflow-panel-kicker">WORKFLOW</span>
              <strong>节点库</strong>
            </div>
            <Tooltip title="收起节点库">
              <Button type="text" size="small" aria-label="收起节点库" icon={<MenuFoldOutlined />} onClick={() => setLibraryOpen(false)} />
            </Tooltip>
          </div>
          <div className="workflow-library-tabs" role="tablist" aria-label="节点类型">
            <span className="is-active" role="tab" aria-selected="true">节点</span>
            <span role="tab" aria-selected="false">工具</span>
          </div>
          <div className="workflow-library-search">
            <SearchOutlined />
            <Input aria-label="搜索节点" bordered={false} value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索节点、数据源、脚本" />
          </div>
          <div className="workflow-library-list">
            {Object.keys(groupedDefinitions).length ? Object.entries(groupedDefinitions).map(([category, items]) => (
              <section key={category} className="workflow-library-group">
                <div className="workflow-library-group-title">{category}</div>
                {items.map(item => (
                  <button
                    key={item.type}
                    type="button"
                    className="workflow-library-item"
                    disabled={!canWrite}
                    onClick={() => onAddNode(item.type)}
                    title={item.description}
                  >
                    <span className="workflow-library-icon" style={{ background: item.accent }}>{item.icon}</span>
                    <span>{item.label}</span>
                  </button>
                ))}
              </section>
            )) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的节点" />}
          </div>
          <div className="workflow-library-footnote">点击节点添加到画布，拖拽节点右侧圆点连接下一步</div>
        </aside>
      )}

      <section className="workflow-canvas-viewport" aria-label="流程画布" ref={viewportRef}>
        {!libraryOpen && (
          <Button className="workflow-floating-toggle workflow-library-toggle" type="default" size="small" icon={<MenuUnfoldOutlined />} onClick={() => setLibraryOpen(true)}>
            节点库
          </Button>
        )}
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeClick={(_, node) => onSelectNode(node as WorkflowNode)}
          onPaneClick={() => onSelectNode(undefined)}
          onNodesDelete={deleted => onDeleteNodes((deleted as WorkflowNode[]).filter(isNodeDeletable))}
          isValidConnection={isValidConnection}
          deleteKeyCode="Delete"
          fitView
          fitViewOptions={{ padding: 0.22, minZoom: 0.55, maxZoom: 1.2 }}
          minZoom={0.35}
          maxZoom={1.5}
          defaultEdgeOptions={{ type: 'smoothstep', style: { stroke: '#6f8fd1', strokeWidth: 2.2 } }}
          connectionLineStyle={{ stroke: '#2f6df6', strokeWidth: 2.2 }}
          onlyRenderVisibleElements
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1.1} color="#cbd7e8" />
          <Controls position="bottom-right" showInteractive={false} />
          <MiniMap
            position="bottom-left"
            pannable
            zoomable
            nodeColor={node => definitions.find(item => item.type === (node.data as WorkflowNodeData).kind)?.accent || '#a8b8d4'}
            maskColor="rgba(244, 248, 253, .78)"
          />
          <Panel position="top-left" className="workflow-viewport-toolbar">
            <span>{nodes.length} 个节点 · {edges.length} 条连线</span>
            <span className="workflow-viewport-toolbar-divider" />
            <span>拖拽画布移动视图</span>
          </Panel>
          <Panel position="top-right" className="workflow-dify-toolbar">
            <Tooltip title="添加注释"><Button aria-label="添加注释" icon={<CommentOutlined />} disabled={!canWrite} onClick={() => onAddNode('comment')} /></Tooltip>
            <Tooltip title="整理节点"><Button aria-label="整理节点" icon={<LayoutOutlined />} disabled={!canWrite || !onOrganize} onClick={onOrganize} /></Tooltip>
            <Tooltip title="导出图片"><Button aria-label="导出图片" icon={<DownloadOutlined />} onClick={() => {
              const target = viewportRef.current?.querySelector('.react-flow__viewport') as HTMLElement | null;
              if (!target) return;
              void toPng(target, { backgroundColor: '#f4f8fd', pixelRatio: 2 }).then(url => {
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = `流程-${new Date().toISOString().slice(0, 10)}.png`;
                anchor.click();
              });
            }} /></Tooltip>
          </Panel>
        </ReactFlow>
      </section>

      {propertiesOpen ? (
        <aside className="workflow-properties" aria-label="节点配置">
          <div className="workflow-properties-heading">
            <div>
              <span className="workflow-panel-kicker">{selectedNode ? 'NODE CONFIGURATION' : 'FLOW CONFIGURATION'}</span>
              <strong>{selectedNode ? (selectedNode.data.label || definitions.find(item => item.type === selectedNode.data.kind)?.label || '节点配置') : '流程设置'}</strong>
            </div>
            <Tooltip title="收起配置面板">
              <Button type="text" size="small" aria-label="收起配置面板" icon={<MenuFoldOutlined />} onClick={() => setPropertiesOpen(false)} />
            </Tooltip>
          </div>
          <div className="workflow-properties-body">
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
  return <Button type="text" danger size="small" disabled={disabled} icon={<DeleteOutlined />} onClick={onClick}>删除节点</Button>;
}
