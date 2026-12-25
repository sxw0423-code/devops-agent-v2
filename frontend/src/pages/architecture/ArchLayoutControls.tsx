import { useEffect, useRef, useState } from 'react';
import { useReactFlow, type Viewport } from '@xyflow/react';
import { LoaderCircle } from 'lucide-react';
import { toast } from 'sonner';
import type { ArchGraphData, ArchGraphEdge, ArchRoutingMode } from '@/api/types';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { withBasePath } from '@/lib/basePath';
import { isArchContainerType, resolveLayoutEdge } from './archMeta';
import type { LayoutRequest } from './archLayout';
import workerUrl from './archLayout.worker?worker&url';

// Leave the toolbar and the bottom-right minimap outside the fitted node area.
export const architectureFit = { padding: { x: '6%', top: '56px', bottom: '154px' }, maxZoom: 1.15 } as const;

interface Props extends ArchGraphData {
  disabled: boolean;
  revision: number;
  routingMode: ArchRoutingMode;
  onApply: (graph: ArchGraphData) => void;
}

// Only send geometry and relationships to the worker, never hydrated inventory or UI callbacks.
function snapshot({ nodes, edges }: ArchGraphData): ArchGraphData {
  return {
    nodes: nodes.map(({ id, type, parentId, position, width, height, style, measured, data }) => ({
      id, type, parentId, position, width, height, measured,
      style: style && { width: style.width, height: style.height },
      data: {
        description: Boolean(data.description), role: data.role, direction: data.direction,
        linked_external_node_ids: data.linked_external_node_ids,
        linked_middleware_node_ids: data.linked_middleware_node_ids,
      },
    })),
    edges: edges.map(({ id, source, target, sourceHandle, targetHandle, layoutRoute, label, data }) => ({
      id, source, target, sourceHandle, targetHandle, layoutRoute, label,
      data: {
        bendOffset: data?.bendOffset, crossCenterKind: data?.crossCenterKind, linkScope: data?.linkScope,
        direction: data?.direction, order: data?.order, lineStyle: data?.lineStyle, strokeWidth: data?.strokeWidth,
        opacity: data?.opacity, protocol: data?.protocol, port: data?.port,
      },
    })),
  };
}

function geometryKey(graph: ArchGraphData) {
  // Expanding a previously hidden child reports its first DOM measurement.
  // Only an authored resize or move should invalidate a layout undo.
  return JSON.stringify([
    graph.nodes.map(n => [n.id, n.type, n.parentId, n.position.x, n.position.y,
      n.width, n.height, n.style?.width, n.style?.height]),
    graph.edges.map(e => [e.id, e.source, e.target, e.sourceHandle, e.targetHandle,
      e.data?.bendOffset, e.layoutRoute?.sourceHandle, e.layoutRoute?.targetHandle, e.layoutRoute?.resetBend]),
  ]);
}

function applyRoute(edge: ArchGraphEdge, next: ArchGraphEdge) {
  const current = resolveLayoutEdge(edge);
  const sourceHandle = next.sourceHandle || 'bottom';
  const targetHandle = next.targetHandle || 'top';
  if (sourceHandle === (current.sourceHandle || 'bottom') && targetHandle === (current.targetHandle || 'top') &&
    current.data?.bendOffset === next.data?.bendOffset) return edge;
  const resetBend = edge.data?.bendOffset != null && next.data?.bendOffset == null;
  return { ...edge, layoutRoute: { sourceHandle, targetHandle, resetBend } };
}

// Worker results and undo snapshots have the same IDs and order as the input.
// Merge just the geometry so a name, link or resource edit can never be undone here.
function mergeLayout(graph: ArchGraphData, layout: ArchGraphData, undo = false): ArchGraphData {
  return {
    nodes: graph.nodes.map((n, i) => {
      const { position, width, height, style } = layout.nodes[i];
      if (!isArchContainerType(n.type) || (width === n.width && height === n.height)) return { ...n, position };
      return {
        ...n, position, width, height,
        style: { ...n.style, width: style?.width, height: style?.height },
        measured: layout.nodes[i].measured,
      };
    }),
    edges: graph.edges.map((e, i) => undo ? { ...e, layoutRoute: layout.edges[i].layoutRoute } : applyRoute(e, layout.edges[i])),
  };
}

export function ArchLayoutControls(props: Props) {
  const rf = useReactFlow();
  const latest = useRef(props);
  latest.current = props;
  const worker = useRef<Worker | null>(null);
  const [running, setRunning] = useState(false);
  const [undo, setUndo] = useState<{ before: ArchGraphData; afterKey: string; viewport?: Viewport } | null>(null);

  useEffect(() => () => {
    worker.current?.terminate();
    worker.current = null;
  }, []);

  function stop() {
    worker.current?.terminate();
    worker.current = null;
    setRunning(false);
  }

  function run(edgesOnly: boolean) {
    const before = snapshot(props);
    const { routingMode, revision } = props;
    const viewport = edgesOnly ? undefined : rf.getViewport();
    const fail = (reason: string) => {
      stop();
      toast.error(reason);
    };
    try {
      const job = new Worker(withBasePath(workerUrl), { type: 'module' });
      worker.current = job;
      setRunning(true);
      job.onerror = () => {
        if (worker.current === job) fail('布局计算失败，已保留原图');
      };
      job.onmessage = ({ data }: MessageEvent<{ graph?: ArchGraphData; error?: string }>) => {
        if (worker.current !== job) return;
        stop();
        if (!data.graph) return toast.error(data.error || '布局计算失败，已保留原图');
        const current = latest.current;
        if (current.disabled || revision !== current.revision || routingMode !== current.routingMode ||
          JSON.stringify(before) !== JSON.stringify(snapshot(current))) {
          return toast.info('计算期间画布已变化，请重新优化');
        }
        const next = mergeLayout(current, data.graph);
        const afterKey = geometryKey(next);
        if (afterKey === geometryKey(current)) return toast.info('当前布局已较优，未做改动');
        setUndo({ before, afterKey, viewport });
        current.onApply(next);
        if (!edgesOnly) void rf.fitView({ ...architectureFit, duration: 320 });
        toast.success(edgesOnly ? '已优化连线，节点位置未变' : '已优化布局');
      };
      job.postMessage({ ...before, routingMode, edgesOnly } satisfies LayoutRequest);
    } catch {
      fail('无法启动布局计算，已保留原图');
    }
  }

  function restore() {
    if (!undo) return;
    setUndo(null);
    if (geometryKey(props) !== undo.afterKey) return toast.info('节点或连线已调整，保留当前修改');
    props.onApply(mergeLayout(props, undo.before, true));
    if (undo.viewport) void rf.setViewport(undo.viewport, { duration: 240 });
    toast.success('已撤销上次优化');
  }

  return (
    <SlidingSegmented
      size="xs"
      value={null}
      onChange={(action) => {
        if (running) stop();
        else if (action === 'undo') restore();
        else run(action === 'edges');
      }}
      options={[
        {
          id: 'layout',
          label: running ? <><LoaderCircle aria-hidden className="h-3 w-3 animate-spin" />取消优化</> : '优化布局',
          disabled: !running && (props.disabled || props.nodes.length < 2),
        },
        {
          id: 'edges', label: '仅优化连线', title: '保持节点位置，仅优化连线端口和走向',
          disabled: running || props.disabled || !props.edges.length,
        },
        ...(undo ? [{
          id: 'undo', label: '撤销', ariaLabel: '撤销上次优化', title: '撤销上次优化',
          disabled: running || props.disabled,
        }] : []),
      ]}
    />
  );
}
