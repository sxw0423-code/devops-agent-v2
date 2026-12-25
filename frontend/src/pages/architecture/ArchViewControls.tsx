import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow, type NodeChange, type Viewport } from '@xyflow/react';
import { ArrowLeft, Cpu, Layers, Link2, Route } from 'lucide-react';
import type { ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { collapseArchitecture, traceArchitecture, type TraceDepth, type TraceDirection } from './archGraphViews';
import { externalNodeDetails, isArchContainerType } from './archMeta';

export const traceFit = { padding: { x: '8%', top: '28px', bottom: '44px' }, maxZoom: 1.15 } as const;

// All view state is local. Only the editor and layout worker own draft geometry.
export function useArchView(nodes: ArchGraphNode[], edges: ArchGraphEdge[], viewMode: 'draft' | 'published' | 'diff') {
  const rf = useReactFlow();
  const [foldedLayers, setFoldedLayers] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [exploring, setExploring] = useState(false);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [direction, setDirection] = useState<TraceDirection>('both');
  const [depth, setDepth] = useState<TraceDepth>(2);
  const originalViewport = useRef<Viewport | null>(null);
  const active = exploring && viewMode !== 'diff';
  const byId = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  const anchor = active && anchorId ? byId.get(anchorId) : undefined;

  const collapsed = useMemo(() => {
    const result = new Set<string>();
    if (foldedLayers.size && viewMode !== 'diff' && !anchor) {
      for (const node of nodes) {
        if (node.parentId && foldedLayers.has(node.parentId)) result.add(node.parentId);
      }
    }
    return result;
  }, [nodes, foldedLayers, viewMode, anchor]);

  // A previously folded child can be measured for the first time inside the
  // trace. Keep those measurements separate from the synchronised graph.
  const [sizes, setSizes] = useState(new Map<string, { width: number; height: number }>());
  const trace = useMemo(() => {
    if (!anchor) return null;
    const measured = !sizes.size ? nodes : nodes.map(n => sizes.has(n.id) ? { ...n, measured: sizes.get(n.id) } : n);
    return traceArchitecture({ nodes: measured, edges }, anchor.id, direction, depth);
  }, [nodes, edges, anchor, direction, depth, sizes]);
  function measureTrace(changes: NodeChange[]) {
    if (!anchor) return;
    setSizes(old => {
      let next = old;
      for (const c of changes) {
        if (c.type !== 'dimensions' || !c.dimensions) continue;
        const node = byId.get(c.id);
        if (!node || isArchContainerType(node.type)) continue;
        const prev = old.get(c.id) ?? node.measured;
        const { width, height } = c.dimensions;
        if (width <= 0 || height <= 0 || (width === prev?.width && height === prev.height)) continue;
        if (next === old) next = new Map(old);
        next.set(c.id, { width, height });
      }
      return next;
    });
  }
  const graph = useMemo(() => trace?.graph ?? (collapsed.size
    ? collapseArchitecture({ nodes, edges }, collapsed)
    : { nodes, edges }), [nodes, edges, collapsed, trace]);

  const clearBundle = useCallback(() => setExpanded(old => old.size ? new Set() : old), []);
  const expandBundle = useCallback((ids: string[]) => setExpanded(new Set(ids)), []);
  const toggleLayer = useCallback((id: string, reveal = false) => {
    setFoldedLayers(old => {
      if (reveal && !old.has(id)) return old;
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    clearBundle();
  }, [clearBundle]);
  const revealLayer = useCallback((id: string) => toggleLayer(id, true), [toggleLayer]);

  const back = useCallback(() => {
    setAnchorId(null);
    setSizes(old => old.size ? new Map() : old);
    clearBundle();
  }, [clearBundle]);
  const focus = useCallback((id: string) => {
    setAnchorId(id);
    clearBundle();
  }, [clearBundle]);

  function toggleExplore() {
    back();
    if (!active) {
      setDirection('both');
      setDepth(2);
    }
    setExploring(!active);
  }

  useEffect(() => {
    back();
  }, [viewMode, back]);
  useEffect(() => {
    if (anchorId && !anchor) back(); // A collaborator may have deleted the inspected node.
  }, [anchorId, anchor, back]);
  useEffect(() => {
    if (!active) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) back();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [active, back]);

  // Capture once per inspection, including when switching directly between centres.
  const focusedId = anchor?.id;
  useEffect(() => {
    if (!focusedId) {
      if (originalViewport.current) {
        void rf.setViewport(originalViewport.current);
        originalViewport.current = null;
      }
      return;
    }
    originalViewport.current ??= rf.getViewport();
    const frame = requestAnimationFrame(() => void rf.fitView(traceFit));
    return () => cancelAnimationFrame(frame);
  }, [rf, focusedId, direction, depth, sizes]);

  return {
    active, anchor, trace, graph, byId, collapsed, toggleLayer, revealLayer, toggleExplore,
    back, focus, direction, setDirection, depth, setDepth, expanded, clearBundle, expandBundle, measureTrace,
  };
}

type View = ReturnType<typeof useArchView>;

function nodeLabel(node: ArchGraphNode) {
  if (node.type === 'external') return externalNodeDetails(node.data).peerName;
  return String(node.data.label || node.data.resolved?.middleware?.name || node.id);
}

export function ArchViewControls({ view, onSwitch, disabled }: { view: View; onSwitch: () => void; disabled: boolean }) {
  return (
    <button
      type="button" aria-pressed={view.active} aria-label="链路探索"
      title={view.active ? '关闭链路探索，恢复节点操作' : '选择节点，追踪上下游与关联资源'}
      disabled={disabled}
      onClick={() => { onSwitch(); view.toggleExplore(); }}
      className={`lg-press inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${
        view.active ? 'border-transparent bg-[image:var(--brand-cta)] text-white shadow-sm' :
          'border-[var(--brand-blue)]/25 bg-[var(--surface)] text-[var(--brand-blue)] hover:bg-[var(--brand-blue-soft)]'
      }`}
    >
      <Route className="h-3.5 w-3.5" />链路探索
      {view.active && <span className="h-1.5 w-1.5 rounded-full bg-emerald-300" />}
    </button>
  );
}

export function ArchTraceControls({ view }: { view: View }) {
  const { trace, anchor } = view;
  const calls = trace ? trace.graph.edges.length - trace.associationEdgeCount : 0;
  return (
    <div className="flex flex-wrap items-center justify-center gap-2 border-b border-[var(--border)] bg-[var(--brand-blue-soft)]/50 px-3 py-1.5 text-xs">
      {!anchor || !trace ? (
        <span role="status" className="inline-flex items-center gap-2 text-[var(--brand-blue)]">
          <Route className="h-3.5 w-3.5" />链路探索已开启，点击节点查看上下游
        </span>
      ) : (
        <>
          <strong className="max-w-56 truncate text-[var(--brand-blue)]" title={nodeLabel(anchor)}>{nodeLabel(anchor)}</strong>
          <SlidingSegmented<TraceDirection>
            size="xs" value={view.direction} onChange={d => { view.clearBundle(); view.setDirection(d); }}
            options={[{ id: 'up', label: '上游' }, { id: 'both', label: '双向' }, { id: 'down', label: '下游' }]}
          />
          <SlidingSegmented
            size="xs" value={String(view.depth)}
            onChange={d => { view.clearBundle(); view.setDepth(d === 'all' ? 'all' : d === '1' ? 1 : 2); }}
            options={[{ id: '1', label: '1 层' }, { id: '2', label: '2 层' }, { id: 'all', label: '全部' }]}
          />
          <span className="inline-flex items-center gap-2 text-[11px] text-[var(--text-muted)]" role="status">
            {trace.graph.edges.length ? `${calls} 条调用连线` : '当前方向无调用连线'}
            {trace.associationEdgeCount > 0 && (
              <span className="inline-flex items-center gap-1" title="根据中间件与存储关联补齐，仅在探索中显示，不计入调用层数">
                <span className="w-4 border-t-2 border-dashed border-amber-600" />
                {trace.associationEdgeCount} 条配置关联
              </span>
            )}
          </span>
          <button type="button" onClick={view.back} className="lg-pill lg-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[var(--brand-blue)]">
            <ArrowLeft className="h-3.5 w-3.5" />返回全图
          </button>
        </>
      )}
    </div>
  );
}

export function ArchTraceAssociations({ view }: { view: View }) {
  const rows = view.trace?.associations;
  if (!rows?.length) return null;
  const title = rows.every(r => r.node.type === 'service') ? '关联服务'
    : rows.every(r => r.node.type === 'external') ? '关联外部系统'
    : '关联服务与外部系统';
  return (
    <section data-arch-associations="true" className="mx-3 mb-3 max-h-[30%] shrink-0 overflow-y-auto rounded-xl border border-dashed border-teal-500/40 bg-[var(--brand-teal-soft)]/75 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-[var(--brand-teal)]">
        <Layers className="h-3.5 w-3.5" />
        <strong>{title} · {rows.length}</strong>
        <span className="ml-auto text-[11px] text-[var(--text-muted)]">配置关联 · 不计入调用层数</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(185px,100%),1fr))] gap-2">
        {rows.map(({ node, serviceIds }) => {
          const references = serviceIds.map(id => view.byId.get(id)).filter(n => n !== undefined).map(nodeLabel).join('、');
          const peer = node.type === 'external' ? externalNodeDetails(node.data) : null;
          const layer = peer && node.parentId ? view.byId.get(node.parentId) : undefined;
          const label = peer?.peerName ?? nodeLabel(node);
          const detail = [peer?.directionLabel, peer?.detail].filter(Boolean).join(' · ');
          const Icon = peer ? Link2 : Cpu;
          return (
            <button key={node.id} type="button" data-arch-association={node.id}
              onClick={() => view.focus(node.id)} title={[label, detail, `关联 ${references}`].filter(Boolean).join('\n')}
              className="lg-card-dense lg-press flex min-w-0 flex-col gap-1 rounded-lg border border-[var(--border)] px-3 py-2 text-left hover:border-teal-500">
              <span className="flex w-full items-center gap-1.5 text-xs font-semibold">
                <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--brand-teal)]" /><span className="truncate">{label}</span>
              </span>
              {detail && <span className="w-full truncate text-[11px] text-[var(--text)]">{detail}</span>}
              <span className="w-full truncate text-[11px] text-[var(--text-muted)]">
                {layer?.type === 'external_layer' && `${nodeLabel(layer)} · `}关联 {references}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
