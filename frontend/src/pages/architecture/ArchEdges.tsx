import { useCallback } from 'react';
import { BaseEdge, EdgeLabelRenderer, useReactFlow, type EdgeProps } from '@xyflow/react';
import type { ArchEdgeLinkScope, ArchRoutingMode } from '@/api/types';
import { ARCH_BUNDLE_DOT_RADIUS, ARCH_EDGE_COLOR, resolveEdgeDashArray, resolveEdgeOpacity, resolveEdgeStrokeWidth } from './archMeta';
import { computeArchEdgePath, type GraphEdgePath } from './archRouting';

function CometBeam({ path, reverse = false, scope = 'internal' }: { path: string; reverse?: boolean; scope?: ArchEdgeLinkScope }) {
  const tailCls = reverse ? 'arch-comet-tail-rev' : 'arch-comet-tail';
  const orbCls = reverse ? 'arch-comet-orb-rev' : 'arch-comet-orb';
  const outerTail = scope === 'cross_center' ? 'rgba(168, 85, 247, 0.44)' : scope === 'external' ? 'rgba(34, 211, 238, 0.42)' : 'rgba(251, 146, 60, 0.44)';
  const innerTail = scope === 'cross_center' ? '#9333ea' : scope === 'external' ? '#06b6d4' : '#f97316';
  const orbHalo = scope === 'cross_center' ? 'rgba(147, 51, 234, 0.46)' : scope === 'external' ? 'rgba(6, 182, 212, 0.45)' : 'rgba(234, 88, 12, 0.48)';
  return (
    <g className="pointer-events-none" data-arch-flow-beam={reverse ? 'reverse' : 'forward'}>
      <path d={path} pathLength={100} fill="none" stroke={outerTail} strokeWidth={8.5} className={tailCls} />
      <path d={path} pathLength={100} fill="none" stroke={innerTail} strokeWidth={4.2} className={tailCls} />
      <path d={path} pathLength={100} fill="none" stroke={orbHalo} strokeWidth={13} className={orbCls} />
      <path d={path} pathLength={100} fill="none" stroke="#ffffff" strokeWidth={6} className={orbCls} />
    </g>
  );
}

export function ArchFlowEdge({
  id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
  label, markerStart, markerEnd, style, selected, data,
}: EdgeProps) {
  const d = (data || {}) as Record<string, any>;
  const rf = useReactFlow();
  const order = typeof d.order === 'number' && Number.isFinite(d.order) && d.order >= 1 ? Math.floor(d.order) : null;
  const routingMode: ArchRoutingMode = d._routingMode === 'orthogonal' ? 'orthogonal' : 'bezier';
  const bendOffset = typeof d.bendOffset === 'number' && Number.isFinite(d.bendOffset) ? d.bendOffset : 0;
  const route = d._route as GraphEdgePath | undefined;
  const bundle = route?.bundle;
  const { path: edgePath, labelX, labelY, avoided, draggableSegment } = route ?? computeArchEdgePath({
    sourceId: source, targetId: target, sourceX, sourceY, targetX, targetY,
    sourcePosition, targetPosition, obstacles: [], routingMode, bendOffset,
  });
  const textLabel = String(label || '').trim();
  const canDragBend = Boolean(d._canEdit && selected && routingMode === 'orthogonal' && draggableSegment && d._onUpdateBendOffset);

  const handleBendPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (!draggableSegment || !d._onUpdateBendOffset) return;
      if (e.button !== 0) return;
      e.stopPropagation();
      const startClient = draggableSegment.axis === 'y' ? e.clientY : e.clientX;
      const startOffset = bendOffset || (route?.laneOffset || 0);
      const zoom = Math.max(0.05, rf.getZoom());
      let dragged = false;
      const onMove = (ev: PointerEvent) => {
        const curClient = draggableSegment.axis === 'y' ? ev.clientY : ev.clientX;
        if (!dragged && Math.abs(curClient - startClient) < 3) return;
        dragged = true;
        const delta = Math.round((curClient - startClient) / zoom);
        d._onUpdateBendOffset(id, startOffset + delta);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [draggableSegment, d, bendOffset, route?.laneOffset, rf, id],
  );
  const hasOrder = order !== null;
  const phase: 'active' | 'passed' | 'waiting' | undefined =
    hasOrder && (d._flowPhase === 'active' || d._flowPhase === 'passed' || d._flowPhase === 'waiting')
      ? d._flowPhase
      : undefined;
  const isFlowing = Boolean(phase);
  const isActive = phase === 'active';
  const isPassed = phase === 'passed';
  const isWaiting = phase === 'waiting';
  const cycle = Number(d._flowCycle ?? 0);
  const linkScope: ArchEdgeLinkScope =
    d._linkScope === 'cross_center' ? 'cross_center' : d._linkScope === 'external' ? 'external' : 'internal';
  const isCrossCenter = linkScope === 'cross_center';
  const isExternal = linkScope === 'external';
  const isDimmed = d._highlightState === 'dimmed' && !selected;
  const palette = ARCH_EDGE_COLOR[linkScope];

  const edgeStroke = !isFlowing
    ? (selected ? palette.selected : style?.stroke || palette.static)
    : isActive
      ? (selected ? palette.selected : palette.active)
      : isPassed
        ? (selected ? palette.selected : palette.passed)
        : (selected ? palette.selected : palette.waiting);

  const defaultWidth = isActive ? 2.6 : isFlowing ? 1.9 : 1.8;
  const customWidth = resolveEdgeStrokeWidth(d.strokeWidth, Number(style?.strokeWidth) || defaultWidth);
  const edgeStrokeWidth = selected ? Math.max(customWidth + 0.8, 2.8) : customWidth;

  const customDash = resolveEdgeDashArray(d.lineStyle);
  const baseOpacity = resolveEdgeOpacity(d.opacity ?? style?.opacity);
  const phaseFactor = isWaiting && !selected ? 0.58 : isPassed && !selected ? 0.78 : 1;
  const edgeOpacity = Math.max(0.1, baseOpacity * phaseFactor * (isDimmed ? 0.25 : 1));

  const glowStroke = isCrossCenter
    ? (isActive ? 'rgba(147, 51, 234, 0.32)' : 'rgba(124, 58, 237, 0.16)')
    : isExternal
      ? (isActive ? (selected ? 'rgba(0, 68, 124, 0.32)' : 'rgba(6, 182, 212, 0.28)') : 'rgba(0, 123, 132, 0.14)')
      : (isActive ? 'rgba(234, 88, 12, 0.30)' : 'rgba(217, 119, 6, 0.16)');

  return (
    <g data-arch-avoided={avoided ? 'true' : 'false'}>
      {isFlowing && (isActive || isPassed) && (
        <path
          d={edgePath}
          fill="none"
          stroke={glowStroke}
          strokeWidth={isActive ? Math.max(edgeStrokeWidth + 5.4, selected ? 9.5 : 8) : Math.max(edgeStrokeWidth + 2.5, 4.5)}
          style={{ opacity: edgeOpacity }}
          className="pointer-events-none transition-all duration-300"
        />
      )}
      <path
        data-arch-edge-halo="true"
        d={route?.haloPath ?? edgePath}
        fill="none"
        stroke="var(--bg)"
        strokeWidth={edgeStrokeWidth + 5.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ opacity: isDimmed ? 0.25 : 0.92 }}
        className="pointer-events-none"
      />
      <BaseEdge
        id={id}
        path={edgePath}
        markerStart={markerStart}
        markerEnd={markerEnd}
        className={isActive ? 'arch-edge-flow' : isWaiting ? 'arch-edge-flow-waiting' : undefined}
        style={{
          ...style,
          stroke: edgeStroke,
          strokeWidth: edgeStrokeWidth,
          ...(customDash ? { strokeDasharray: customDash } : {}),
          opacity: edgeOpacity,
        }}
      />
      {isActive && !isDimmed && (
        <g key={`flow-${cycle}`} className="pointer-events-none" style={{ opacity: baseOpacity }}>
          <CometBeam path={edgePath} scope={linkScope} />
          {d.direction === 'bidirectional' && <CometBeam path={edgePath} reverse scope={linkScope} />}
        </g>
      )}
      {bundle && bundle.ids[0] === id && (
        <EdgeLabelRenderer>
          <button
            type="button"
            data-arch-bundle="true"
            className="nodrag nopan pointer-events-auto absolute z-[1001] grid h-6 w-6 cursor-pointer place-items-center rounded-full bg-transparent focus-visible:outline-2 disabled:cursor-default"
            style={{
              left: bundle.x, top: bundle.y, transform: 'translate(-50%, -50%) scale(var(--arch-badge-scale, 1))',
              opacity: isDimmed ? 0.55 : 1,
            }}
            aria-label={`展开 ${bundle.ids.length} 条汇聚连线`}
            title={`展开 ${bundle.ids.length} 条汇聚连线`}
            disabled={!d._onExpandBundle}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              d._onExpandBundle?.(bundle.ids);
            }}
          >
            <svg aria-hidden width="20" height="20" viewBox="-10 -10 20 20">
              <circle r={ARCH_BUNDLE_DOT_RADIUS} fill={edgeStroke} />
            </svg>
          </button>
        </EdgeLabelRenderer>
      )}
      {textLabel && (
        <EdgeLabelRenderer>
          <div
            data-arch-edge-label="true"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              opacity: Math.max(isDimmed ? 0.25 : 0.4, edgeOpacity),
            }}
            className={`lg-pill nodrag nopan pointer-events-none absolute inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold shadow-xs transition-colors duration-300 ${
              isCrossCenter
                ? isActive
                  ? 'border-violet-500/60 bg-violet-50/80 text-violet-800 dark:bg-violet-950/70 dark:text-violet-200'
                  : 'border-violet-400/50 bg-violet-50/75 text-violet-700 dark:bg-violet-950/65 dark:text-violet-300'
                : isExternal
                  ? isActive
                    ? 'border-[#0284c7]/50 bg-sky-50/80 text-[#00447c] dark:bg-sky-950/70 dark:text-sky-200'
                    : 'border-[#00447c]/35 bg-sky-50/75 text-[#00447c] dark:bg-sky-950/65 dark:text-sky-300'
                  : isActive
                    ? 'border-amber-500/60 bg-amber-50/80 text-amber-800 dark:bg-amber-950/70 dark:text-amber-200'
                    : isFlowing
                      ? 'border-amber-500/35 text-[var(--text)]'
                      : 'border-[var(--border)]/70 text-[var(--text)]'
            }`}
          >
            <span className="max-w-[96px] truncate">{textLabel}</span>
          </div>
        </EdgeLabelRenderer>
      )}
      {canDragBend && draggableSegment && (
        <EdgeLabelRenderer>
          <button
            type="button"
            data-arch-bend-handle="true"
            title="拖动调整连线位置，双击复位"
            onPointerDown={handleBendPointerDown}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              d._onUpdateBendOffset?.(id, 0);
            }}
            style={{
              left: `${draggableSegment.midX}px`,
              top: `${draggableSegment.midY + (textLabel ? 18 : 0)}px`,
              transform: 'translate(-50%, -50%)',
            }}
            className={`nodrag nopan pointer-events-auto absolute flex items-center justify-center rounded-full border-2 border-white bg-[var(--brand-blue)] shadow-md transition-colors hover:bg-[#0284c7] hover:ring-2 hover:ring-sky-300/70 ${
              draggableSegment.axis === 'y' ? 'h-3 w-7 cursor-ns-resize' : 'h-7 w-3 cursor-ew-resize'
            }`}
          />
        </EdgeLabelRenderer>
      )}
    </g>
  );
}

export const ARCH_EDGE_TYPES = { arch_flow: ArchFlowEdge } as const;
