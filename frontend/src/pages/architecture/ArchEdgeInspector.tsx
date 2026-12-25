import type { CSSProperties } from 'react';
import { RotateCcw, Trash2, X } from 'lucide-react';
import type { ArchCrossCenterKind, ArchEdgeLineStyle, ArchEdgeLinkScope, ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { handleSpecularPointerMove, SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Button, Field, Input, Textarea } from '@/components/ui/primitives';
import {
  ARCH_EDGE_COLOR,
  CROSS_CENTER_KIND_META,
  isAutoCrossCenterEdge,
  resolveEdgeDashArray,
  resolveEdgeLinkScope,
  resolveEdgeOpacity,
  resolveEdgeStrokeWidth,
} from './archMeta';

interface ArchEdgeInspectorProps {
  selectedEdge: ArchGraphEdge;
  canvasNodes?: ArchGraphNode[];
  canEdit: boolean;
  onUpdateEdge: (edgeId: string, patch: { label?: string; data?: Record<string, any> }) => void;
  onDeleteEdge: (edgeId: string) => void;
  onClose: () => void;
}

function resolveNodeDisplayName(node: ArchGraphNode | undefined, fallbackId: string): string {
  if (!node) return fallbackId;
  const d = node.data || {};
  return String(
    d.resolved?.external?.peer_system_name ||
      d.resolved?.middleware?.name ||
      d.label ||
      fallbackId,
  );
}

function ArchEdgeLivePreview({
  sourceName,
  targetName,
  strokeColor,
  strokeWidth,
  lineStyle,
  opacity,
  isBidi,
  label,
  order,
  linkScope,
}: {
  sourceName: string;
  targetName: string;
  strokeColor: string;
  strokeWidth: number;
  lineStyle: ArchEdgeLineStyle;
  opacity: number;
  isBidi: boolean;
  label: string;
  order: number | null;
  linkScope: ArchEdgeLinkScope;
}) {
  const dash = resolveEdgeDashArray(lineStyle);
  const previewStroke = Math.min(4.5, Math.max(1.2, strokeWidth));
  return (
    <div className="arch-micro-grid border-b border-[var(--border)]/50 bg-slate-900/[0.035] px-4 py-3.5 dark:bg-white/[0.04]">
      <div className="flex items-center gap-2">
        <span
          title={sourceName}
          className="lg-card-dense max-w-[104px] shrink-0 truncate rounded-md px-2 py-1 text-[11px] font-medium text-[var(--text)] shadow-2xs"
        >
          {sourceName}
        </span>
        <div className="relative flex min-w-0 flex-1 flex-col items-center justify-center">
          <svg
            viewBox="0 0 120 26"
            className="h-6 w-full overflow-visible"
            aria-hidden="true"
          >
            <g opacity={opacity}>
              <line
                x1={isBidi ? 11 : 3}
                y1={13}
                x2={109}
                y2={13}
                stroke={strokeColor}
                strokeWidth={previewStroke}
                strokeDasharray={dash}
                strokeLinecap="round"
              />
              {isBidi && <polygon points="12,8.5 3,13 12,17.5" fill={strokeColor} />}
              <polygon points="108,8.5 117,13 108,17.5" fill={strokeColor} />
            </g>
          </svg>
          {(label || order != null) && (
            <div className="mt-0.5 flex max-w-full items-center gap-1">
              {order != null && (
                <span
                  className={`shrink-0 rounded px-1 py-px font-mono text-[9.5px] font-semibold ${
                    linkScope === 'cross_center'
                      ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                      : linkScope === 'external'
                        ? 'bg-[var(--brand-blue-soft)] text-[var(--brand-blue)]'
                        : 'bg-amber-500/15 text-amber-700'
                  }`}
                >
                  #{order}
                </span>
              )}
              {label && (
                <span className="lg-pill truncate rounded-full px-1.5 py-px text-[10px] font-medium text-[var(--text-muted)]">
                  {label}
                </span>
              )}
            </div>
          )}
        </div>
        <span
          title={targetName}
          className="lg-card-dense max-w-[104px] shrink-0 truncate rounded-md px-2 py-1 text-[11px] font-medium text-[var(--text)] shadow-2xs"
        >
          {targetName}
        </span>
      </div>
    </div>
  );
}

const LINE_STYLE_OPTIONS: ReadonlyArray<{ id: ArchEdgeLineStyle; label: string; dash?: string }> = [
  { id: 'solid', label: '实线' },
  { id: 'dashed', label: '虚线', dash: '5 3' },
  { id: 'dotted', label: '点线', dash: '1.5 3' },
];

export function ArchEdgeInspector({
  selectedEdge,
  canvasNodes,
  canEdit,
  onUpdateEdge,
  onDeleteEdge,
  onClose,
}: ArchEdgeInspectorProps) {
  const ed = selectedEdge.data || {};
  const nodeById = canvasNodes ? new Map(canvasNodes.map((n) => [n.id, n])) : undefined;
  const autoCrossCenter = isAutoCrossCenterEdge(selectedEdge, nodeById);
  const linkScope = resolveEdgeLinkScope(selectedEdge, nodeById);
  const isCrossCenter = linkScope === 'cross_center';
  const isExtLink = linkScope === 'external';
  const curCrossKind: ArchCrossCenterKind = (ed.crossCenterKind as ArchCrossCenterKind) || 'traffic';
  const strokeColor = ARCH_EDGE_COLOR[linkScope].static;
  const curStrokeWidth = resolveEdgeStrokeWidth(ed.strokeWidth, 1.8);
  const curLineStyle: ArchEdgeLineStyle = ed.lineStyle || 'solid';
  const curOpacity = resolveEdgeOpacity(ed.opacity);
  const curDirection = ed.direction || 'oneway';
  const isBidi = curDirection === 'bidirectional';
  const orderVal = typeof ed.order === 'number' && Number.isFinite(ed.order) && ed.order >= 1 ? Math.floor(ed.order) : null;
  const hasCustomStyle =
    ed.strokeWidth != null ||
    (ed.lineStyle && ed.lineStyle !== 'solid') ||
    (ed.opacity != null && ed.opacity < 1) ||
    (typeof ed.bendOffset === 'number' && Math.abs(ed.bendOffset) >= 2);

  const sourceName = resolveNodeDisplayName(nodeById?.get(selectedEdge.source), selectedEdge.source);
  const targetName = resolveNodeDisplayName(nodeById?.get(selectedEdge.target), selectedEdge.target);
  const widthPct = `${Math.round(((curStrokeWidth - 1) / 5) * 100)}%`;
  const opacityPct = `${Math.round(((Math.round(curOpacity * 100) - 15) / 85) * 100)}%`;

  return (
    <aside
      onPointerMove={handleSpecularPointerMove}
      className="lg-sheet-surface lg-lens-refract flex w-96 shrink-0 flex-col border-l border-[var(--border)]/50"
    >
      <div className="flex items-center justify-between border-b border-[var(--border)]/50 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-[13.5px] font-semibold tracking-tight text-[var(--text)]">访问链路属性</h3>
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
              isCrossCenter
                ? 'bg-violet-500/12 text-violet-700 dark:text-violet-300'
                : isExtLink
                  ? 'bg-[var(--brand-blue-soft)] text-[var(--brand-blue)]'
                  : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
            }`}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: strokeColor }} />
            {isCrossCenter ? '跨中心连接' : isExtLink ? '外部跨界连接' : '内部系统连接'}
          </span>
        </div>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="关闭属性面板">
          <X className="h-4 w-4" />
        </Button>
      </div>

      <ArchEdgeLivePreview
        sourceName={sourceName}
        targetName={targetName}
        strokeColor={strokeColor}
        strokeWidth={curStrokeWidth}
        lineStyle={curLineStyle}
        opacity={curOpacity}
        isBidi={isBidi}
        label={String(selectedEdge.label || '').trim()}
        order={orderVal}
        linkScope={linkScope}
      />

      <div className="flex-1 space-y-5 overflow-y-auto px-4 py-4">
        <section className="space-y-3">
          <div className="text-[11px] font-semibold tracking-wider text-[var(--text-subtle)]">链路信息</div>
          <Field
            label="链路归属"
            hint={autoCrossCenter ? '两端节点位于不同数据中心，已自动识别为跨中心连线' : '可手动标记为跨中心连线（无数据中心容器时同样适用）'}
          >
            <SlidingSegmented
              fullWidth
              disabled={!canEdit || autoCrossCenter}
              value={isCrossCenter ? 'cross_center' : 'auto'}
              onChange={(next) => {
                if (next === 'cross_center') {
                  const kindMeta = CROSS_CENTER_KIND_META[curCrossKind];
                  onUpdateEdge(selectedEdge.id, {
                    data: {
                      ...ed,
                      linkScope: 'cross_center',
                      crossCenterKind: curCrossKind,
                      lineStyle: ed.lineStyle || kindMeta.defaultLineStyle,
                    },
                  });
                } else {
                  onUpdateEdge(selectedEdge.id, {
                    data: { ...ed, linkScope: 'auto', crossCenterKind: undefined },
                  });
                }
              }}
              options={[
                { id: 'auto', label: autoCrossCenter ? '自动（跨中心）' : '自动识别' },
                { id: 'cross_center', label: '跨中心连线' },
              ]}
            />
          </Field>
          {isCrossCenter && (
            <Field label="跨中心类型" hint={CROSS_CENTER_KIND_META[curCrossKind].hint}>
              <SlidingSegmented
                fullWidth
                disabled={!canEdit}
                value={curCrossKind}
                onChange={(next) => {
                  const kindMeta = CROSS_CENTER_KIND_META[next];
                  onUpdateEdge(selectedEdge.id, {
                    data: { ...ed, crossCenterKind: next, lineStyle: kindMeta.defaultLineStyle },
                  });
                }}
                options={[
                  { id: 'traffic', label: '跨中心调用' },
                  { id: 'replication', label: '数据同步' },
                  { id: 'failover', label: '灾备切换' },
                ]}
              />
            </Field>
          )}
          <Field label="显示标签">
            <Input
              disabled={!canEdit}
              value={selectedEdge.label || ''}
              onChange={(e) => onUpdateEdge(selectedEdge.id, { label: e.target.value })}
              placeholder="例如：交易请求 / 异步通知（可选）"
            />
          </Field>
          <Field label="箭头方向">
            <SlidingSegmented
              fullWidth
              disabled={!canEdit}
              value={curDirection as 'oneway' | 'bidirectional'}
              onChange={(next) => onUpdateEdge(selectedEdge.id, { data: { ...ed, direction: next } })}
              options={[
                { id: 'oneway', label: '单向（源 → 目标）' },
                { id: 'bidirectional', label: '双向（源 ⇄ 目标）' },
              ]}
            />
          </Field>
          <Field label="流量编号顺序（可选）" hint="用于画布「流动」模式按序演示，同号将并行流动">
            <div className="relative flex items-center">
              <Input
                type="number"
                min={1}
                max={99}
                disabled={!canEdit}
                value={ed.order ?? ''}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  const parsed = raw ? Math.max(1, Math.min(99, Math.floor(Number(raw)))) : null;
                  onUpdateEdge(selectedEdge.id, {
                    data: { ...ed, order: parsed && Number.isFinite(parsed) ? parsed : null },
                  });
                }}
                placeholder="例如 1 / 2（可同号并行）"
                className={canEdit && ed.order != null ? 'pr-14' : undefined}
              />
              {canEdit && ed.order != null && (
                <button
                  type="button"
                  onClick={() => onUpdateEdge(selectedEdge.id, { data: { ...ed, order: null } })}
                  className="absolute right-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-[var(--text-subtle)] transition hover:bg-[var(--bg)] hover:text-[var(--text)]"
                >
                  清除
                </button>
              )}
            </div>
          </Field>
        </section>

        <section className="space-y-3 border-t border-[var(--border)]/80 pt-4">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-wider text-[var(--text-subtle)]">连线样式</span>
            {canEdit && hasCustomStyle && (
              <button
                type="button"
                onClick={() =>
                  onUpdateEdge(selectedEdge.id, {
                    data: { ...ed, strokeWidth: undefined, lineStyle: 'solid', opacity: 1, bendOffset: undefined },
                  })
                }
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-subtle)] transition hover:bg-[var(--bg)] hover:text-[var(--accent)]"
              >
                <RotateCcw className="h-3 w-3" />
                恢复默认
              </button>
            )}
          </div>
          <Field label="线条类型">
            <SlidingSegmented
              fullWidth
              disabled={!canEdit}
              value={curLineStyle}
              onChange={(next) => onUpdateEdge(selectedEdge.id, { data: { ...ed, lineStyle: next } })}
              options={LINE_STYLE_OPTIONS.map((opt) => {
                const active = curLineStyle === opt.id;
                return {
                  id: opt.id,
                  label: (
                    <>
                      <svg viewBox="0 0 22 6" className="h-1.5 w-5 shrink-0" aria-hidden="true">
                        <line
                          x1="1"
                          y1="3"
                          x2="21"
                          y2="3"
                          stroke={active ? strokeColor : 'currentColor'}
                          strokeWidth="2"
                          strokeDasharray={opt.dash}
                          strokeLinecap="round"
                        />
                      </svg>
                      {opt.label}
                    </>
                  ),
                };
              })}
            />
          </Field>
          <div className="grid grid-cols-2 gap-4 pt-0.5">
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[var(--text-muted)]">线条粗细</span>
                <span className="lg-pill rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums text-[var(--text)]">
                  {curStrokeWidth.toFixed(1)}px
                </span>
              </div>
              <input
                aria-label="线条粗细"
                type="range"
                min={1}
                max={6}
                step={0.5}
                disabled={!canEdit}
                value={curStrokeWidth}
                onChange={(e) => onUpdateEdge(selectedEdge.id, { data: { ...ed, strokeWidth: Number(e.target.value) } })}
                className="arch-range"
                style={{ '--range-pct': widthPct, '--range-color': strokeColor } as CSSProperties}
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[var(--text-muted)]">透明度</span>
                <span className="lg-pill rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums text-[var(--text)]">
                  {Math.round(curOpacity * 100)}%
                </span>
              </div>
              <input
                aria-label="连线透明度"
                type="range"
                min={15}
                max={100}
                step={5}
                disabled={!canEdit}
                value={Math.round(curOpacity * 100)}
                onChange={(e) => onUpdateEdge(selectedEdge.id, { data: { ...ed, opacity: Number(e.target.value) / 100 } })}
                className="arch-range"
                style={{ '--range-pct': opacityPct, '--range-color': strokeColor } as CSSProperties}
              />
            </div>
          </div>
        </section>

        <section className="space-y-2.5 border-t border-[var(--border)]/60 pt-4">
          <div className="text-[11px] font-semibold tracking-wider text-[var(--text-subtle)]">备注说明</div>
          <Textarea
            aria-label="备注说明"
            rows={2}
            disabled={!canEdit}
            value={ed.note || ''}
            onChange={(e) => onUpdateEdge(selectedEdge.id, { data: { ...ed, note: e.target.value } })}
            placeholder="记录协议、端口、鉴权或容灾说明…"
            className="text-xs"
          />
        </section>
      </div>

      {canEdit && (
        <div className="border-t border-[var(--border)]/50 bg-slate-900/[0.035] px-4 py-2.5 dark:bg-white/[0.04]">
          <button
            type="button"
            onClick={() => onDeleteEdge(selectedEdge.id)}
            className="lg-press inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--brand-red)]/25 bg-[var(--brand-red-soft)]/50 px-3 py-1.5 text-xs font-medium text-[var(--brand-red)] transition hover:border-[var(--brand-red)] hover:bg-[var(--brand-red)] hover:text-white"
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除该连线
          </button>
        </div>
      )}
    </aside>
  );
}
