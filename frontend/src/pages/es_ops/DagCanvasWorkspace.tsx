import { memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useState, type Ref } from 'react';
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
} from '@xyflow/react';
import { CheckCircle2, ChevronDown, ChevronRight, Code2, Maximize2, Minimize2, Play, Plus, Save, Trash2, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import type { DagNodeType, PlaybookGraphModel } from '@/api/types';

import { Badge, Button, Field, Input, NativeSelect, Textarea } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { EdgeConditionInspector, classifyEdgeCondition, summarizeEdgeCondition, type EdgeConditionSpec } from './EdgeConditionInspector';
import { NodeConfigForm } from './NodeConfigForm';
import { NodeIoOverlay, type NodeRunOverlay } from './NodeIoOverlay';
import { collectQueryOutputNames } from './QueryExtractEditor';
import { collectUpstreamVariables } from './upstreamVars';

export type { NodeRunOverlay };

const PRIMARY_NODE_TYPES: DagNodeType[] = ['intake', 'query', 'transform', 'llm'];

const NODE_META: Record<DagNodeType, { label: string; color: string; desc: string }> = {
  intake: { label: '客诉解析', color: 'border-l-[#00447C]', desc: '抽取手机号/订单/时间窗与字典映射' },
  query: { label: 'ES/MySQL 查询', color: 'border-l-[#007B84]', desc: '只读 ES SQL / DSL / MySQL 并抽取字段' },
  transform: { label: '管道变换/核验', color: 'border-l-[#2563EB]', desc: '{{ expr | sm3 / base64_decode / json_get }} 与字段比对' },
  branch: { label: '条件分叉', color: 'border-l-[#D97706]', desc: '强类型条件评估，输出 true / false 两条边' },
  for_each: { label: '批量扇出', color: 'border-l-[#0E9AA7]', desc: '对列表结果隔离作用域并发遍历' },
  llm: { label: 'LLM 推理结论', color: 'border-l-[#E21836]', desc: '基于上游证据生成结构化根因报告' },
};

function edgeDisplayMeta(customLabel?: string, cond?: EdgeConditionSpec | null) {
  const condStr = summarizeEdgeCondition(cond);
  const tone = classifyEdgeCondition(cond);
  const label = customLabel || condStr || undefined;
  const stroke =
    tone === 'positive'
      ? '#007B84'
      : tone === 'negative'
        ? '#E21836'
        : tone === 'else'
          ? '#D97706'
          : tone === 'custom'
            ? '#00447C'
            : undefined;
  return { label, style: stroke ? { stroke, strokeWidth: 2 } : undefined };
}

function OpsDagNode({ data, selected }: NodeProps) {
  const d = data as {
    label: string;
    nodeType: DagNodeType;
    config?: Record<string, unknown>;
    overlay?: NodeRunOverlay;
    ioExpanded?: boolean;
    onToggleIo?: () => void;
  };
  const meta = NODE_META[d.nodeType] || NODE_META.query;
  const ov = d.overlay;
  const isIoExpanded = Boolean(ov && d.ioExpanded);
  const rawSqlTrim = d.nodeType === 'query' ? String(d.config?.sql || '').trim() : '';
  const isDsl = d.nodeType === 'query' && (rawSqlTrim.startsWith('{') || /^(GET|POST)\s+/i.test(rawSqlTrim));
  const queryOutKeys = d.nodeType === 'query' ? collectQueryOutputNames(d.config || {}) : [];

  return (
    <div
      className={cn(
        'lg-card-dense rounded-xl border border-l-4 px-3 py-2.5 transition-shadow',
        isIoExpanded ? 'w-80 max-w-96 shadow-lg' : 'min-w-48 max-w-60 shadow-sm',
        meta.color,
        selected ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/25' : 'border-[var(--border)]',
      )}
    >
      <Handle type="target" position={Position.Left} className="!h-2.5 !w-2.5 !bg-[var(--accent)]" />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--text-subtle)]">{meta.label}</span>
        {isDsl && (
          <span className="rounded bg-[var(--brand-blue-soft)] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-[var(--brand-blue)]">
            DSL
          </span>
        )}
        {ov && (
          ov.status === 'skipped' ? (
            <span className="rounded bg-[var(--surface-muted)] px-1.5 py-0.5 text-[9.5px] text-[var(--text-subtle)]">跳过</span>
          ) : (
            <span className="inline-flex items-center gap-1 font-mono text-[10px]">
              {ov.status === 'completed' ? <CheckCircle2 className="h-3 w-3 text-[var(--success)]" /> : <XCircle className="h-3 w-3 text-[var(--danger)]" />}
              {ov.latency_ms}ms
            </span>
          )
        )}
      </div>
      <div className="mt-1 truncate text-xs font-semibold text-[var(--text)]">{d.label}</div>
      {queryOutKeys.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {queryOutKeys.slice(0, 3).map((k) => (
            <span key={k} className="rounded bg-[var(--brand-teal-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--brand-teal)]">
              out:{k}
            </span>
          ))}
          {queryOutKeys.length > 3 && <span className="text-[9.5px] text-[var(--text-subtle)]">+{queryOutKeys.length - 3}</span>}
        </div>
      )}
      {ov && <NodeIoOverlay nodeType={d.nodeType} overlay={ov} expanded={isIoExpanded} onToggle={() => d.onToggleIo?.()} />}
      <Handle id="default" type="source" position={Position.Right} className="!h-2.5 !w-2.5 !bg-[var(--accent)]" />
    </div>
  );
}

const NODE_TYPES = { opsNode: OpsDagNode };


export const DagCanvasWorkspace = memo(function DagCanvasWorkspace({
  ref,
  graph,
  overlays,
  saving,
  onSave,
  onDirtyChange,
  onRunAll,
}: {
  ref?: Ref<() => PlaybookGraphModel>;
  graph: PlaybookGraphModel;
  overlays: Record<string, NodeRunOverlay>;
  saving: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSave: (next: PlaybookGraphModel) => void;
  onRunAll: (currentGraph: PlaybookGraphModel) => void;
}) {
  const [nodes, setNodes] = useState<Node[]>(() =>
    (graph.nodes || []).map((n) => ({
      id: n.id, type: 'opsNode', position: n.position || { x: 80, y: 80 },
      data: { label: n.label || n.id, nodeType: n.type, config: n.config || {}, overlay: overlays[n.id] },
    })),
  );
  const [edges, setEdges] = useState<Edge[]>(() =>
    (graph.edges || []).map((e, i) => {
      const cond = (e.condition as EdgeConditionSpec | null) || null;
      const customLabel = e.label || '';
      const disp = edgeDisplayMeta(customLabel, cond);
      return {
        id: e.id || `e_${i}`, source: e.source, target: e.target,
        sourceHandle: 'default',
        label: disp.label, style: disp.style,
        data: { condition: cond, customLabel },
        animated: true,
      };
    }),
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [inspectorWidth, setInspectorWidth] = useState(480);
  const [showRawJson, setShowRawJson] = useState(false);
  const [expandedIoIds, setExpandedIoIds] = useState<Record<string, boolean>>({});

  const toggleNodeIo = useCallback((nodeId: string) => {
    setExpandedIoIds((prev) => ({ ...prev, [nodeId]: !prev[nodeId] }));
  }, []);

  const overlayNodeIds = useMemo(
    () => nodes.map((n) => n.id).filter((id) => Boolean(overlays[id])),
    [nodes, overlays],
  );
  const allIoExpanded = overlayNodeIds.length > 0 && overlayNodeIds.every((id) => Boolean(expandedIoIds[id]));

  const toggleAllIo = () => {
    const nextVal = !allIoExpanded;
    const nextMap: Record<string, boolean> = {};
    for (const id of overlayNodeIds) nextMap[id] = nextVal;
    setExpandedIoIds(nextMap);
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = inspectorWidth;
    const onMove = (ev: MouseEvent) => setInspectorWidth(Math.min(760, Math.max(360, startW + (startX - ev.clientX))));
    const onUp = () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const renderedNodes = useMemo(
    () =>
      nodes.map((n) => {
        const ov = overlays[n.id];
        const ioExpanded = Boolean(ov && expandedIoIds[n.id]);
        return {
          ...n,
          zIndex: ioExpanded ? 30 : 0,
          data: { ...n.data, overlay: ov, ioExpanded, onToggleIo: () => toggleNodeIo(n.id) },
        };
      }),
    [nodes, overlays, expandedIoIds, toggleNodeIo],
  );
  const selectedNode = useMemo(() => nodes.find((n) => n.id === selectedId) || null, [nodes, selectedId]);
  const selectedEdge = useMemo(() => edges.find((e) => e.id === selectedEdgeId) || null, [edges, selectedEdgeId]);
  const nodeUpstreamVars = useMemo(
    () => (selectedNode ? collectUpstreamVariables(selectedNode.id, nodes, edges, false) : []),
    [selectedNode, nodes, edges],
  );
  const edgeUpstreamVars = useMemo(
    () => (selectedEdge ? collectUpstreamVariables(selectedEdge.source, nodes, edges, true) : []),
    [selectedEdge, nodes, edges],
  );

  const onNodesChange = useCallback((changes: NodeChange[]) => setNodes((nds) => applyNodeChanges(changes, nds)), []);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => setEdges((eds) => applyEdgeChanges(changes, eds)), []);
  const onConnect = useCallback(
    (conn: Connection) =>
      setEdges((eds) => {
        const disp = edgeDisplayMeta('', null);
        return addEdge({ ...conn, sourceHandle: 'default', animated: true, label: disp.label, style: disp.style, data: { condition: null, customLabel: '' } }, eds);
      }),
    [],
  );

  function updateSelectedEdge(patch: { customLabel?: string; condition?: EdgeConditionSpec | null }) {
    if (!selectedEdgeId) return;
    setEdges((prev) =>
      prev.map((e) => {
        if (e.id !== selectedEdgeId) return e;
        const prevData = (e.data as { condition?: EdgeConditionSpec | null; customLabel?: string } | undefined) || {};
        const customLabel = patch.customLabel !== undefined ? patch.customLabel : (prevData.customLabel || '');
        const condition = patch.condition !== undefined ? patch.condition : (prevData.condition || null);
        const disp = edgeDisplayMeta(customLabel, condition);
        return { ...e, label: disp.label, style: disp.style, data: { condition, customLabel } };
      }),
    );
  }

  function addNode(nodeType: DagNodeType) {
    const id = `${nodeType}_${Date.now().toString(36).slice(-4)}`;
    const defaults: Record<DagNodeType, Record<string, unknown>> = {
      intake: { default_hours: 24 },
      query: { datasource: '', mode: 'es_sql', sql: "SELECT * FROM logs WHERE \"@timestamp\" >= '{{ env.start_utc }}' LIMIT 50", extract: [], outputs: [] },
      transform: { assignments: { phone_sm3: '{{ inputs.phone | sm3 }}' } },
      branch: { all: [{ left: '{{ vars.trace_id }}', op: 'exists' }] },
      for_each: { items_expr: '{{ vars.items }}', max_items: 10 },
      llm: { system_prompt: '基于上游日志证据总结客诉根因。', user_prompt: '{{ vars }}', output_var: 'conclusion' },
    };
    const next: Node = {
      id, type: 'opsNode', position: { x: 100 + nodes.length * 60, y: 120 + (nodes.length % 3) * 80 },
      data: { label: NODE_META[nodeType].label, nodeType, config: defaults[nodeType] },
    };
    setNodes((prev) => [...prev, next]);
    setSelectedEdgeId(null);
    setSelectedId(id);
  }

  function updateSelected(patch: { label?: string; nodeType?: DagNodeType; config?: Record<string, unknown> }) {
    if (!selectedId) return;
    setNodes((prev) => prev.map((n) => (n.id === selectedId ? { ...n, data: { ...n.data, ...patch } } : n)));
  }

  const exportGraph = useCallback((): PlaybookGraphModel => {
    return {
      ...graph,
      schema_version: 2,
      nodes: nodes.map((n) => ({
        id: n.id,
        type: (n.data.nodeType as DagNodeType) || 'query',
        label: String(n.data.label || n.id),
        position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
        config: (n.data.config as Record<string, unknown>) || {},
      })),
      edges: edges.map((e) => {
        const d = (e.data as { condition?: EdgeConditionSpec | null; customLabel?: string } | undefined) || {};
        return {
          id: e.id, source: e.source, target: e.target,
          source_handle: 'default',
          label: d.customLabel || '',
          condition: d.condition || null,
        };
      }),
    };
  }, [graph, nodes, edges]);

  const [initialCanvas] = useState(() => JSON.stringify(exportGraph()));
  const dirty = useMemo(() => JSON.stringify(exportGraph()) !== initialCanvas, [exportGraph, initialCanvas]);
  useLayoutEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  // Preserve untouched imported metadata when only the routing profile changes.
  useImperativeHandle(ref, () => () => dirty ? exportGraph() : graph);

  const selConfig = (selectedNode?.data.config as Record<string, unknown>) || {};

  return (
    <div className="flex h-full min-h-0 overflow-hidden">
      {/* Canvas Column */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div
          className="lg-chrome lg-lens-refract mx-3 mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-3 py-2"
        >
          <div className="flex flex-wrap items-center gap-1">
            {PRIMARY_NODE_TYPES.map((t) => (
              <Button key={t} variant="ghost" size="sm" onClick={() => addNode(t)}>
                <Plus className="h-3.5 w-3.5" />{NODE_META[t].label}
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            {overlayNodeIds.length > 0 && (
              <Button variant="secondary" size="sm" onClick={toggleAllIo}>
                {allIoExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                {allIoExpanded ? '收起全部输入/输出' : '展开全部输入/输出'}
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => onRunAll(exportGraph())}><Play className="h-3.5 w-3.5" />调试</Button>
            <Button variant="primary" size="sm" disabled={saving} onClick={() => onSave(exportGraph())}>
              <Save className="h-3.5 w-3.5" />{saving ? '保存中…' : '保存画布'}
            </Button>
          </div>
        </div>
        <div className="relative min-h-0 flex-1">
          <ReactFlow
            nodes={renderedNodes} edges={edges} nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
            onNodeClick={(_, n) => { setSelectedEdgeId(null); setSelectedId(n.id); }}
            onEdgeClick={(_, e) => { setSelectedId(null); setSelectedEdgeId(e.id); }}
            onPaneClick={() => { setSelectedId(null); setSelectedEdgeId(null); }}
            fitView
          >
            <Background gap={18} size={1} />
            <Controls />
            <MiniMap pannable zoomable nodeColor="#3b82f6" />
          </ReactFlow>
        </div>
      </div>

      {/* Right Inspector: opens on node OR edge click, closes on blank canvas click */}
      {(selectedNode || selectedEdge) && (
      <div className="fixed inset-0 z-30 flex max-w-full shrink-0 md:static md:inset-auto md:z-auto" style={{ width: `min(${inspectorWidth}px, 100vw)` }}>
        <div
          onMouseDown={startResize}
          title="拖拽调整属性栏宽度"
          className="hidden w-1.5 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-[var(--brand-teal)]/50 md:block"
        />
        <aside className="lg-sheet-surface lg-lens-refract flex min-w-0 flex-1 flex-col space-y-4 overflow-y-auto border-l border-[var(--border)]/50 p-4 sm:p-5">
          {selectedEdge ? (() => {
            const srcNode = nodes.find((n) => n.id === selectedEdge.source);
            const srcCfg = (srcNode?.data.config as Record<string, unknown> | undefined) || {};
            return (
              <EdgeConditionInspector
                edgeId={selectedEdge.id}
                sourceId={selectedEdge.source}
                sourceType={String(srcNode?.data.nodeType || '')}
                sourceHasVerify={Array.isArray(srcCfg.verify_rules) && srcCfg.verify_rules.length > 0}
                sourceLabel={String(srcNode?.data.label || selectedEdge.source)}
                targetLabel={String(nodes.find((n) => n.id === selectedEdge.target)?.data.label || selectedEdge.target)}
                label={String((selectedEdge.data as { customLabel?: string } | undefined)?.customLabel || '')}
                condition={((selectedEdge.data as { condition?: EdgeConditionSpec | null } | undefined)?.condition) || null}
                upstreamVars={edgeUpstreamVars}
                onChangeLabel={(lbl) => updateSelectedEdge({ customLabel: lbl })}
                onChangeCondition={(cond) => updateSelectedEdge({ condition: cond })}
                onDelete={() => { setEdges((p) => p.filter((e) => e.id !== selectedEdge.id)); setSelectedEdgeId(null); }}
              />
            );
          })() : selectedNode && (
          <>
            <div className="flex items-center justify-between gap-2">
              <div>
                <Badge tone="accent">{NODE_META[selectedNode.data.nodeType as DagNodeType]?.label}</Badge>
                <div className="mt-1 font-mono text-[11px] text-[var(--text-subtle)]">nodes.{selectedNode.id}</div>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost" size="sm"
                  className="hidden md:inline-flex"
                  title={inspectorWidth >= 600 ? '切回标准宽度' : '切至宽屏属性栏'}
                  onClick={() => setInspectorWidth((w) => (w >= 600 ? 480 : 640))}
                >
                  {inspectorWidth >= 600 ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                  {inspectorWidth >= 600 ? '标准' : '加宽'}
                </Button>
                <Button
                  variant="ghost" size="sm"
                  className="md:hidden"
                  onClick={() => { setSelectedId(null); setSelectedEdgeId(null); }}
                >
                  收起
                </Button>
                <Button
                  variant="ghost" size="icon" aria-label="删除节点"
                  onClick={() => { setNodes((p) => p.filter((n) => n.id !== selectedNode.id)); setEdges((p) => p.filter((e) => e.source !== selectedNode.id && e.target !== selectedNode.id)); setSelectedId(null); }}
                >
                  <Trash2 className="h-4 w-4 text-[var(--danger)]" />
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="节点名称">
                <Input value={String(selectedNode.data.label || '')} onChange={(e) => updateSelected({ label: e.target.value })} />
              </Field>
              <Field label="节点类型">
                <NativeSelect value={String(selectedNode.data.nodeType)} onChange={(e) => updateSelected({ nodeType: e.target.value as DagNodeType })}>
                  {Array.from(new Set([...PRIMARY_NODE_TYPES, selectedNode.data.nodeType as DagNodeType])).map((t) => (
                    <option key={t} value={t}>{NODE_META[t].label} ({t})</option>
                  ))}
                </NativeSelect>
              </Field>
            </div>
            <NodeConfigForm
              nodeId={selectedNode.id}
              nodeType={selectedNode.data.nodeType as DagNodeType}
              config={selConfig}
              allNodes={nodes.map((n) => ({ id: n.id, label: String(n.data.label || n.id), nodeType: n.data.nodeType as DagNodeType }))}
              upstreamVars={nodeUpstreamVars}
              onChange={(nextCfg) => updateSelected({ config: nextCfg })}
            />
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-subtle)]">
                可用上游变量 ({nodeUpstreamVars.length})
              </div>
              <div className="flex flex-wrap gap-1">
                {nodeUpstreamVars.map((v) => (
                  <button
                    key={v.expr} type="button" title={`${v.group} · ${v.desc}`}
                    onClick={() => { void navigator.clipboard?.writeText(v.insertText); toast.success(`已复制 ${v.insertText}`); }}
                    className="lg-pill lg-press rounded-lg px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] hover:border-[var(--brand-teal)] hover:text-[var(--brand-teal)]"
                  >
                    {v.insertText}
                  </button>
                ))}
              </div>
            </div>
            <div className="border-t border-[var(--border)] pt-2">
              <button
                type="button"
                onClick={() => setShowRawJson((v) => !v)}
                className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-subtle)] hover:text-[var(--text)]"
              >
                {showRawJson ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <Code2 className="h-3.5 w-3.5" />高级：查看 / 编辑原始 JSON 配置
              </button>
              {showRawJson && (
                <Textarea
                  rows={6} className="mt-2 font-mono text-[11px]"
                  value={JSON.stringify(selConfig, null, 2)}
                  onChange={(e) => { try { updateSelected({ config: JSON.parse(e.target.value) }); } catch { /* wait valid json */ } }}
                />
              )}
            </div>
          </>
          )}
        </aside>
      </div>
      )}
    </div>
  );
});
