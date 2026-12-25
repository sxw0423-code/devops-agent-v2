import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Handle, NodeResizer, Position, type NodeProps } from '@xyflow/react';
import { AlertTriangle, ArrowUpRight, Box, Building2, ChevronDown, ChevronUp, Cpu, Database, ExternalLink, Globe, HardDrive, Landmark, Layers, Link2, Network, Server, Share2, Smartphone, Store } from 'lucide-react';
import type { ArchDatacenterRole, ArchExternalSourceKind, ArchHost, ArchMiddleware, ArchStorage } from '@/api/types';
import { DATACENTER_ROLE_STYLE, EXTERNAL_SOURCE_KIND_STYLE, externalNodeDetails, formatHostSpecSummary, MW_CATEGORY_STYLE } from './archMeta';

function diffRingClass(diffStatus?: string, hasMissing?: boolean): string {
  if (diffStatus === 'added') return 'ring-2 ring-emerald-500 border-emerald-500';
  if (diffStatus === 'removed') return 'ring-2 ring-rose-500 border-rose-500 opacity-75';
  if (diffStatus === 'modified') return 'ring-2 ring-amber-500 border-amber-500';
  if (hasMissing) return 'ring-2 ring-[var(--brand-red)] border-[var(--brand-red)]';
  return 'border-[var(--border-strong)]';
}

function relationStateClass(relation?: string, dimmed?: boolean): string {
  if (relation === 'external') {
    return 'ring-2 ring-amber-500 border-amber-500 shadow-[0_0_0_5px_rgba(245,158,11,0.22)]';
  }
  if (relation === 'middleware') {
    return 'ring-2 ring-cyan-500 border-cyan-500 shadow-[0_0_0_5px_rgba(6,182,212,0.22)]';
  }
  if (relation === 'service') {
    return 'ring-2 ring-[var(--brand-blue)] border-[var(--brand-blue)] shadow-[0_0_0_5px_rgba(0,68,124,0.20)]';
  }
  if (dimmed) return 'opacity-40';
  return '';
}

function RelationBadge({ relation }: { relation?: string }) {
  if (relation !== 'external' && relation !== 'middleware' && relation !== 'service') return null;
  const cfg =
    relation === 'external'
      ? { bg: 'bg-amber-500', text: '关联外部' }
      : relation === 'middleware'
        ? { bg: 'bg-cyan-600', text: '关联中间件' }
        : { bg: 'bg-[var(--brand-blue)]', text: '关联服务' };
  return (
    <span
      data-arch-relation-highlight={relation}
      className={`pointer-events-none absolute -top-2.5 right-2 z-10 rounded-full px-1.5 py-0.5 text-[9px] font-semibold leading-none text-white shadow-sm ${cfg.bg}`}
    >
      {cfg.text}
    </span>
  );
}

function NodeHandles() {
  const cls = '!h-2.5 !w-2.5 !border-2 !border-white transition-transform hover:!scale-125';
  return (
    <>
      <Handle id="top" type="source" position={Position.Top} className={`${cls} !bg-[var(--brand-blue)]`} />
      <Handle id="right" type="source" position={Position.Right} className={`${cls} !bg-[var(--brand-teal)]`} />
      <Handle id="bottom" type="source" position={Position.Bottom} className={`${cls} !bg-[var(--brand-teal)]`} />
      <Handle id="left" type="source" position={Position.Left} className={`${cls} !bg-[var(--brand-blue)]`} />
    </>
  );
}

const activeHoverClosers = new Set<() => void>();

function useHoverPopover(closeDelayMs = 150) {
  const [hovered, setHovered] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const closeNow = useCallback(() => {
    clearTimer();
    setHovered(false);
  }, [clearTimer]);

  const openNow = useCallback(() => {
    for (const closer of activeHoverClosers) {
      if (closer !== closeNow) closer();
    }
    clearTimer();
    setHovered(true);
  }, [clearTimer, closeNow]);

  const scheduleClose = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setHovered(false);
    }, closeDelayMs);
  }, [clearTimer, closeDelayMs]);

  useEffect(() => {
    activeHoverClosers.add(closeNow);
    return () => {
      activeHoverClosers.delete(closeNow);
      clearTimer();
    };
  }, [clearTimer, closeNow]);

  return { hovered, openNow, scheduleClose, closeNow };
}

function ArchHoverPopover({
  open,
  cardRef,
  widthClass,
  onMouseEnter,
  onMouseLeave,
  children,
}: {
  open: boolean;
  cardRef: RefObject<HTMLDivElement | null>;
  widthClass: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  children: ReactNode;
}) {
  if (!open || typeof document === 'undefined') return null;
  const rect = cardRef.current?.getBoundingClientRect();
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const rawLeft = rect ? rect.left + rect.width / 2 : 0;
  const left = rect ? Math.max(150, Math.min(vw - 150, rawLeft)) : 0;
  const placeAbove = rect ? vh - rect.bottom < 220 && rect.top > 240 : false;
  const top = rect ? (placeAbove ? rect.top - 10 : rect.bottom + 10) : 0;
  const room = Math.max(80, (placeAbove ? top : vh - top) - 56);

  return createPortal(
    <div
      data-arch-hover-popover="true"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      style={{
        left,
        top,
        ...{ '--arch-hover-room': `${room}px` },
        transform: placeAbove ? 'translate(-50%, -100%)' : 'translateX(-50%)',
      }}
      className="pointer-events-auto fixed z-[9999]"
    >
      <div className={`lg-overlay lg-lens-refract lg-prism arch-liquid-glass rounded-xl px-2.5 py-2 ${widthClass}`}>{children}</div>
    </div>,
    document.body,
  );
}

function DomainNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  return (
    <div className={`lg-card-dense relative w-[164px] rounded-xl border px-2.5 py-2 shadow-sm transition ${diffRingClass(d._diffStatus)} ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}>
      <NodeHandles />
      <div className="flex items-center gap-1.5">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--brand-blue-soft)] text-[var(--brand-blue)]">
          <Globe className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[9.5px] font-medium uppercase tracking-wide text-[var(--text-subtle)]">域名入口</div>
          <div className="truncate text-[11.5px] font-semibold text-[var(--text)]">{d.label || d.domain || '未配置域名'}</div>
        </div>
      </div>
      <div className="mt-1.5 truncate font-mono text-[10px] text-[var(--text-muted)]">{d.domain || '未配置域名'}</div>
    </div>
  );
}

function LoadBalancerNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  return (
    <div className={`lg-card-dense relative w-[168px] rounded-xl border px-2.5 py-2 shadow-sm transition ${diffRingClass(d._diffStatus)} ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}>
      <NodeHandles />
      <div className="flex items-center gap-1.5">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]">
          <Network className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[9.5px] font-medium uppercase tracking-wide text-[var(--text-subtle)]">负载均衡</div>
          <div className="truncate text-[11.5px] font-semibold text-[var(--text)]">{d.label || '负载均衡器'}</div>
        </div>
      </div>
      <div className="mt-1 space-y-0.5 font-mono text-[10px] text-[var(--text-muted)]">
        {d.domain && <div className="truncate">{d.domain}</div>}
        {d.vip && <div className="truncate text-[var(--text-subtle)]">VIP: {d.vip}</div>}
        {!d.domain && !d.vip && <div className="text-[var(--text-subtle)]">未配置</div>}
      </div>
    </div>
  );
}

export function ServiceNode({ id, data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  const hosts: ArchHost[] = d.resolved?.hosts || [];
  const hasMissing = Boolean(d.resolved?.has_missing);
  const canEdit = Boolean(d._canEdit);
  const { hovered, openNow, scheduleClose, closeNow } = useHoverPopover();
  const cardRef = useRef<HTMLDivElement>(null);
  const twoCol = hosts.length > 4;
  const hasContainers = hosts.some((h) => h.resource_type === 'container');
  const allContainers = hosts.length > 0 && hosts.every((h) => h.resource_type === 'container');

  return (
    <div
      ref={cardRef}
      onPointerDown={closeNow}
      onDragOver={(e) => {
        if (!canEdit) return;
        if (e.dataTransfer.types.includes('application/x-arch-host')) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onDrop={(e) => {
        if (!canEdit) return;
        const hostId = e.dataTransfer.getData('application/x-arch-host');
        if (hostId && d._onBindHost) {
          e.preventDefault();
          e.stopPropagation();
          d._onBindHost(id, hostId);
        }
      }}
      className={`lg-card-dense relative w-[164px] rounded-xl border px-2.5 py-2 shadow-sm transition ${diffRingClass(d._diffStatus, hasMissing)} ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}
    >
      <RelationBadge relation={d._highlightRelation} />
      <NodeHandles />
      <div className="flex items-center justify-between gap-1.5">
        <div
          data-arch-hover-trigger="true"
          onMouseEnter={openNow}
          onMouseLeave={scheduleClose}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 pr-1"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
            <Cpu className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1 text-[9.5px] font-medium uppercase tracking-wide text-[var(--text-subtle)]">
              <span>应用服务</span>
              {hasContainers && (
                <span className="rounded bg-[var(--brand-teal-soft)] px-1 text-[8.5px] font-semibold text-[var(--brand-teal)]">容器</span>
              )}
            </div>
            <div className="truncate text-[11.5px] font-semibold text-[var(--text)]">{d.label || '未命名服务'}</div>
          </div>
        </div>
        {hasMissing && <span title="包含疑似下线虚机"><AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--brand-red)]" /></span>}
      </div>

      <div className="lg-well mt-1.5 flex items-center justify-between rounded-md px-2 py-1 text-[10.5px]">
        <span
          title={hosts.length > 0 ? formatHostSpecSummary(hosts) : undefined}
          className={hosts.length > 0 ? 'truncate font-mono font-medium text-[var(--text-muted)]' : 'text-[var(--text-subtle)]'}
        >
          {hosts.length > 0 ? formatHostSpecSummary(hosts) : '未绑定虚机'}
        </span>
      </div>

      <ArchHoverPopover open={hovered && hosts.length > 0} cardRef={cardRef} widthClass={twoCol ? 'w-[270px]' : 'w-[168px]'} onMouseEnter={openNow} onMouseLeave={scheduleClose}>
        <div className="mb-1 flex items-center justify-between text-[9.5px] font-semibold text-[var(--text-muted)]">
          <span>{allContainers ? '已绑定容器明细' : hasContainers ? '已绑定计算资源明细' : '已绑定虚机明细'}</span>
          <span>{hosts.length} {allContainers ? '个' : '台'}</span>
        </div>
        <div className={`grid max-h-52 gap-1 overflow-y-auto overscroll-contain ${twoCol ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {hosts.map((h) => (
            <div
              key={h.id}
              className={`rounded-md px-1.5 py-0.5 ${
                h.status === 'missing_suspected'
                  ? 'border border-[var(--brand-red)]/50 bg-[var(--danger-soft)]/70 text-[var(--brand-red)]'
                  : 'arch-liquid-glass-chip'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="truncate text-[10px] font-medium leading-tight text-[var(--text)]">{h.host_name}</span>
                {hasContainers && !allContainers && (
                  <span className="shrink-0 text-[8.5px] text-[var(--brand-teal)]">{h.resource_type === 'container' ? '容器' : '虚机'}</span>
                )}
              </div>
              <div className="truncate font-mono text-[9.5px] leading-tight text-[var(--text-muted)]">{h.service_ip || '-'}</div>
            </div>
          ))}
        </div>
      </ArchHoverPopover>
    </div>
  );
}

function HostContainerNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  const host: ArchHost | undefined = d.resolved?.host;
  const isContainer = host?.resource_type === 'container';
  const hasMissing = Boolean(d.resolved?.has_missing);
  const services: Array<{ id: string; name: string; port?: string }> = d.services || [];
  const { hovered, openNow, scheduleClose, closeNow } = useHoverPopover();
  const cardRef = useRef<HTMLDivElement>(null);

  return (
    <div
      ref={cardRef}
      onPointerDown={closeNow}
      className={`lg-card-dense relative w-[184px] rounded-xl border-2 border-dashed px-2.5 py-2 shadow-sm transition ${diffRingClass(d._diffStatus, hasMissing)} ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}
    >
      <NodeHandles />
      <div className="flex items-center justify-between gap-1.5">
        <div
          data-arch-hover-trigger="true"
          onMouseEnter={openNow}
          onMouseLeave={scheduleClose}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 pr-1"
        >
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${isContainer ? 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]' : 'bg-slate-900/[0.06] text-slate-700 dark:bg-white/10 dark:text-slate-200'}`}>
            {isContainer ? <Box className="h-3.5 w-3.5" /> : <Server className="h-3.5 w-3.5" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[9.5px] font-medium text-[var(--text-subtle)]">{isContainer ? '容器实例' : '宿主机混部容器'}</div>
            <div className="truncate text-[11.5px] font-semibold text-[var(--text)]">{host?.host_name || d.label || (isContainer ? '容器实例' : '宿主机')}</div>
          </div>
        </div>
        {hasMissing && <span title={isContainer ? '容器疑似下线' : '宿主机疑似下线'}><AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--brand-red)]" /></span>}
      </div>
      {isContainer && host?.service_ip && (
        <div className="lg-well mt-1.5 truncate rounded px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
          {host.service_ip}
        </div>
      )}
      <div className="mt-2 space-y-1">
        {services.length === 0 ? (
          <div className="rounded border border-dashed border-[var(--border)] px-2 py-1 text-[11px] text-[var(--text-subtle)]">暂无服务</div>
        ) : (
          services.map((s) => (
            <div key={s.id} className="lg-well flex items-center justify-between rounded-md px-2 py-1 text-[11px]">
              <span className="flex items-center gap-1 font-medium text-[var(--text)]"><Box className="h-3 w-3 text-[var(--brand-blue)]" />{s.name}</span>
              {s.port && <span className="font-mono text-[10px] text-[var(--text-subtle)]">:{s.port}</span>}
            </div>
          ))
        )}
      </div>
      <ArchHoverPopover open={hovered && Boolean(host)} cardRef={cardRef} widthClass="w-44 text-[10px]" onMouseEnter={openNow} onMouseLeave={scheduleClose}>
        <div className="truncate font-medium text-[var(--text)]">{host?.host_name}</div>
        <div className="mt-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">{isContainer ? '容器 IP' : '业务 IP'}：{host?.service_ip || '-'}</div>
        {isContainer && host?.cluster && <div className="mt-0.5 text-[9.5px] text-[var(--text-subtle)]">网络：{host.cluster}</div>}
        {!isContainer && host?.setmeal && <div className="mt-0.5 text-[9.5px] text-[var(--text-subtle)]">规格：{host.setmeal}</div>}
      </ArchHoverPopover>
    </div>
  );
}

function ResourceFacts({ rows }: { rows: [string, string | undefined][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-[10.5px] text-[var(--text)]">
      {rows.map(([label, value]) => value && (
        <div key={label} className="contents">
          <dt className="text-[var(--text-subtle)]">{label}</dt>
          <dd className="min-w-0 break-all">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function MiddlewareNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  const mw: ArchMiddleware | undefined = d.resolved?.middleware;
  const hasMissing = Boolean(d.resolved?.has_missing);
  const refCount: number = d.resolved?.reference_count ?? 1;
  const catStyle = MW_CATEGORY_STYLE[mw?.category || 'other'] || MW_CATEGORY_STYLE.other;
  const { hovered, openNow, scheduleClose, closeNow } = useHoverPopover();
  const cardRef = useRef<HTMLDivElement>(null);
  const trace = Boolean(d._trace);
  const endpoints = trace
    ? [...new Set([...(mw?.endpoints || []), ...(mw?.endpoints_v6 || [])].filter(Boolean))]
    : mw?.endpoints || [];
  const summary = trace
    ? [mw?.architecture, mw?.version, mw?.setmeal].filter(Boolean).join(' · ') || mw?.display_name
    : mw?.display_name || mw?.architecture || '-';
  const twoCol = endpoints.length > 6;

  return (
    <div
      ref={cardRef}
      onPointerDown={closeNow}
      onMouseEnter={trace ? openNow : undefined}
      onMouseLeave={trace ? scheduleClose : undefined}
      style={{ borderLeftColor: hasMissing ? 'var(--brand-red)' : catStyle.color }}
      className={`lg-card-dense relative w-[172px] rounded-xl border border-l-4 px-2.5 py-2 shadow-sm transition ${diffRingClass(d._diffStatus, hasMissing)} ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}
    >
      <RelationBadge relation={d._highlightRelation} />
      <NodeHandles />
      <div className="flex items-center justify-between gap-1.5">
        <div
          data-arch-hover-trigger="true"
          onMouseEnter={trace ? undefined : openNow}
          onMouseLeave={trace ? undefined : scheduleClose}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 pr-1"
        >
          <span style={{ backgroundColor: catStyle.bg, color: catStyle.color }} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md">
            <Database className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1 text-[9.5px] font-medium text-[var(--text-subtle)]">
              <span className="truncate">{mw?.mw_type || (trace ? '中间件' : 'middleware')}</span>
              {mw?.allocation_mode === 'shared' && refCount > 1 && (
                <span className="shrink-0 rounded bg-[var(--brand-teal-soft)] px-1 text-[8.5px] font-semibold text-[var(--brand-teal)]">公共×{refCount}</span>
              )}
            </div>
            <div className="truncate text-[11.5px] font-semibold text-[var(--text)]">{mw?.name || d.label || '中间件'}</div>
          </div>
        </div>
        {hasMissing && <span title="中间件疑似下线"><AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--brand-red)]" /></span>}
      </div>
      {summary && (
        <div className="mt-1 flex items-center justify-between gap-1.5 text-[10px] text-[var(--text-muted)]">
          <span className="truncate">{summary}</span>
          {!trace && endpoints.length > 0 && <span className="shrink-0 text-[9.5px] text-[var(--accent)]">{endpoints.length} 端点</span>}
        </div>
      )}
      {trace && endpoints.length > 0 && (
        <div className="lg-well mt-1 flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
          <span className="truncate">{endpoints[0]}</span>
          {endpoints.length > 1 && <span className="ml-auto shrink-0 text-[var(--accent)]">+{endpoints.length - 1}</span>}
        </div>
      )}

      <ArchHoverPopover open={hovered && (endpoints.length > 0 || (trace && Boolean(mw)))} cardRef={cardRef}
        widthClass={`${twoCol ? 'w-[320px]' : trace ? 'w-[240px]' : 'w-[216px]'} ${trace ? '!bg-[var(--surface)]' : ''}`}
        onMouseEnter={openNow} onMouseLeave={scheduleClose}>
        <div className="mb-1.5 flex items-center justify-between border-b border-[var(--border)]/70 pb-1 text-[10px] font-semibold text-[var(--text)]">
          <span className="truncate">{mw?.name || d.label || '访问地址明细'}</span>
          <span className="shrink-0 text-[var(--text-subtle)]">{endpoints.length} 个端点</span>
        </div>
        <div className={`space-y-1.5 overflow-y-auto overscroll-contain ${trace ? 'max-h-[min(18rem,var(--arch-hover-room))]' : 'max-h-56'}`}>
          {trace && hovered && mw && <ResourceFacts rows={[
            ['类型', mw.mw_type], ['名称', mw.display_name], ['架构', mw.architecture],
            ['版本', mw.version], ['规格', mw.setmeal], ['站点', [mw.site_name, mw.area_name].filter(Boolean).join(' · ')],
            ['健康状态', mw.health_status],
          ]} />}
          <div className={`grid gap-1.5 font-mono text-[10.5px] font-medium text-[var(--text)] ${twoCol ? 'grid-cols-2' : 'grid-cols-1'}`}>
            {endpoints.map((ep, idx) => (
              <div key={idx} title={ep} className="arch-liquid-glass-chip break-all rounded-md px-2 py-1 leading-snug">{ep}</div>
            ))}
          </div>
        </div>
      </ArchHoverPopover>
    </div>
  );
}

export function StorageNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  const stg: ArchStorage | undefined = d.resolved?.storage;
  const isPvc = stg?.storage_type === 'pvc';
  const hasMissing = Boolean(d.resolved?.has_missing);
  const { hovered, openNow, scheduleClose, closeNow } = useHoverPopover();
  const cardRef = useRef<HTMLDivElement>(null);
  const trace = Boolean(d._trace && stg);
  return (
    <div
      ref={cardRef}
      data-arch-hover-trigger={trace || undefined}
      onMouseEnter={trace ? openNow : undefined}
      onMouseLeave={trace ? scheduleClose : undefined}
      onPointerDown={trace ? closeNow : undefined}
      className={`lg-card-dense relative w-[168px] rounded-xl border px-2.5 py-2 shadow-sm transition ${diffRingClass(d._diffStatus, hasMissing)} ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}
    >
      <RelationBadge relation={d._highlightRelation} />
      <NodeHandles />
      <div className="flex items-center gap-1.5">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-amber-50 text-amber-700">
          <HardDrive className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[9.5px] font-medium text-[var(--text-subtle)]">{isPvc ? '容器存储 PVC' : 'NFS 共享存储'}</div>
          <div className="truncate text-[11.5px] font-semibold text-[var(--text)]">{stg?.nfs_size || d.label || (isPvc ? 'PVC 存储' : 'NFS 存储')}</div>
        </div>
        {hasMissing && <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--brand-red)]" />}
      </div>
      <div className="mt-1 truncate font-mono text-[9.5px] text-[var(--text-muted)]">{stg?.nfs_direct_name || d.label}</div>
      {trace && !isPvc && stg?.nfs_data_size && (
        <div className="mt-1 truncate text-[10px] text-[var(--text-muted)]">已用 {stg.nfs_data_size}</div>
      )}
      {trace && hovered && stg && (
        <ArchHoverPopover open cardRef={cardRef} widthClass="w-[236px]" onMouseEnter={openNow} onMouseLeave={scheduleClose}>
          <div className="max-h-44 overflow-y-auto overscroll-contain">
            <ResourceFacts rows={[
              [isPvc ? 'PVC 名称' : '共享路径', stg.nfs_direct_name],
              ['本地目录', isPvc ? undefined : stg.local_dir],
              ['容量', stg.nfs_size], ['已用', isPvc ? undefined : stg.nfs_data_size],
              [isPvc ? '关联服务' : '挂载主机', stg.mount_hosts?.map(h => [h.host_name, h.service_ip].filter(Boolean).join(' ')).join('、')],
            ]} />
          </div>
        </ArchHoverPopover>
      )}
    </div>
  );
}

export function ExternalNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  const { linkedSys, peerName, endpoints, services: linkedServices, directionLabel, detail } = externalNodeDetails(d);
  const linkedSystemId = String(d.linked_system_id || linkedSys?.id || '').trim();
  const isLinkedSystem = Boolean(linkedSystemId);
  const hasMissing = Boolean(d.resolved?.has_missing);
  const { hovered, openNow, scheduleClose, closeNow } = useHoverPopover();
  const cardRef = useRef<HTMLDivElement>(null);
  const twoCol = endpoints.length > 6;
  const rawLinkedServiceIds: string[] = Array.isArray(d.linked_service_ids) ? d.linked_service_ids : [];
  const linkedServiceCount = linkedServices.length || rawLinkedServiceIds.length;
  const onNavigateSystem = d._onNavigateSystem as ((sysId: string, focusServiceId?: string, newTab?: boolean) => void) | undefined;
  const showPopover = hovered && (isLinkedSystem || endpoints.length > 0);
  const popoverWidth = isLinkedSystem
    ? (twoCol ? 'w-[292px]' : 'w-[244px]')
    : (twoCol ? 'w-[280px]' : 'w-[196px]');

  return (
    <div
      ref={cardRef}
      onPointerDown={closeNow}
      className={`lg-card-dense relative w-[164px] rounded-xl border-2 border-dashed px-2.5 py-2 shadow-sm transition ${
        isLinkedSystem ? 'bg-[var(--brand-blue-soft)]/45' : ''
      } ${diffRingClass(d._diffStatus, hasMissing)} ${
        !d._diffStatus && !hasMissing && isLinkedSystem ? 'border-[var(--brand-blue)]/50' : ''
      } ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}
    >
      <RelationBadge relation={d._highlightRelation} />
      <NodeHandles />
      <div className="flex items-center justify-between gap-1">
        <div
          data-arch-hover-trigger="true"
          onMouseEnter={openNow}
          onMouseLeave={scheduleClose}
          className="inline-flex min-w-0 flex-1 items-center gap-1.5 pr-0.5"
        >
          <span
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${
              isLinkedSystem ? 'bg-[var(--brand-blue)]/15 text-[var(--brand-blue)]' : 'bg-slate-200 text-slate-700'
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className={`truncate text-[9.5px] font-medium ${isLinkedSystem ? 'text-[var(--brand-blue)]' : 'text-[var(--text-subtle)]'}`}>
              {isLinkedSystem ? (linkedSys?.code ? `关联系统 · ${linkedSys.code}` : '关联系统') : '外部系统'}
              {d._trace && directionLabel && ` · ${directionLabel}`}
            </div>
            <div className="truncate text-[11.5px] font-semibold text-[var(--text)]" title={peerName}>{peerName}</div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {hasMissing && (
            <span title={linkedSys?.missing ? '关联业务系统不存在' : '外部系统或关联服务疑似下线'}>
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--brand-red)]" />
            </span>
          )}
          {isLinkedSystem && !linkedSys?.missing && onNavigateSystem && (
            <button
              type="button"
              data-arch-jump-btn="true"
              title="跳转至目标架构拓扑（按住 Cmd/Ctrl 新标签页打开）"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                closeNow();
                onNavigateSystem(linkedSystemId, undefined, e.metaKey || e.ctrlKey);
              }}
              className="nodrag nopan rounded-md p-1 text-[var(--brand-blue)] transition hover:bg-[var(--brand-blue)]/15"
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {d._trace && detail ? (
        <div title={detail} onMouseEnter={openNow} onMouseLeave={scheduleClose}
          className="lg-well mt-1.5 truncate rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
          {detail}
        </div>
      ) : isLinkedSystem && linkedServiceCount > 0 && (
        <div
          onMouseEnter={openNow}
          onMouseLeave={scheduleClose}
          className="lg-well mt-1.5 flex items-center justify-between rounded-md px-2 py-0.5 text-[10px] font-medium text-[var(--brand-blue)]"
        >
          <span>已关联服务</span>
          <span className="font-mono font-semibold">{linkedServiceCount} 个</span>
        </div>
      )}

      <ArchHoverPopover open={showPopover} cardRef={cardRef} widthClass={popoverWidth} onMouseEnter={openNow} onMouseLeave={scheduleClose}>
        {isLinkedSystem && (
          <div className={endpoints.length > 0 ? 'mb-2 border-b border-[var(--border)]/70 pb-2' : ''}>
            <div className="mb-1.5 flex items-center justify-between border-b border-[var(--border)]/70 pb-1 text-[10px] font-semibold text-[var(--text)]">
              <span>关联服务</span>
              <span className="text-[9.5px] font-normal text-[var(--text-subtle)]">
                {linkedSys?.missing
                  ? '系统不存在'
                  : linkedSys?.source === 'published'
                    ? `已发布 v${linkedSys.published_version}`
                    : '草稿'}
              </span>
            </div>
            {linkedSys?.missing ? (
              <div className="rounded-md border border-[var(--brand-red)]/40 bg-[var(--danger-soft)]/60 px-2 py-1 text-[10px] text-[var(--brand-red)]">
                目标业务系统已被移除
              </div>
            ) : linkedServices.length > 0 ? (
              <div className="max-h-44 space-y-1 overflow-y-auto overscroll-contain">
                {linkedServices.map((svc) => (
                  <button
                    key={svc.id}
                    type="button"
                    disabled={Boolean(svc.missing) || !onNavigateSystem}
                    title={svc.missing ? '目标服务在最新拓扑中已移除' : `点击跳转至「${peerName}」并定位服务「${svc.label}」`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (svc.missing || !onNavigateSystem) return;
                      closeNow();
                      onNavigateSystem(linkedSystemId, svc.id, e.metaKey || e.ctrlKey);
                    }}
                    className={`flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[10px] transition ${
                      svc.missing
                        ? 'border border-[var(--brand-red)]/45 bg-[var(--danger-soft)]/65 text-[var(--brand-red)]'
                        : 'arch-liquid-glass-chip cursor-pointer text-[var(--text)] hover:ring-1 hover:ring-[var(--brand-blue)]/45'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{svc.label}</div>
                      {svc.ips && svc.ips.length > 0 && (
                        <div className="truncate font-mono text-[9px] text-[var(--text-muted)]">
                          {svc.ips.slice(0, 2).join(', ')}{svc.ips.length > 2 ? ` +${svc.ips.length - 2}` : ''}
                        </div>
                      )}
                    </div>
                    {!svc.missing && onNavigateSystem && (
                      <ArrowUpRight className="h-3 w-3 shrink-0 text-[var(--brand-blue)]" />
                    )}
                  </button>
                ))}
              </div>
            ) : (
              <div className="py-1 text-[10px] text-[var(--text-subtle)]">
                暂未指定关联服务（可直接进入系统总览）
              </div>
            )}
          </div>
        )}

        {endpoints.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between border-b border-[var(--border)]/70 pb-1 text-[10px] font-semibold text-[var(--text)]">
              <span>对端地址</span>
              <span className="text-[var(--text-subtle)]">{endpoints.length} 个</span>
            </div>
            <div className={`grid max-h-52 gap-1 overflow-y-auto overscroll-contain font-mono text-[10px] font-medium text-[var(--text)] ${twoCol ? 'grid-cols-2' : 'grid-cols-1'}`}>
              {endpoints.map((ep, idx) => (
                <div key={idx} title={ep} className="arch-liquid-glass-chip break-all rounded-md px-1.5 py-0.5">{ep}</div>
              ))}
            </div>
          </div>
        )}

        {isLinkedSystem && !linkedSys?.missing && onNavigateSystem && (
          <div className="mt-2 flex items-center gap-1.5 border-t border-[var(--border)]/70 pt-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                closeNow();
                onNavigateSystem(linkedSystemId, undefined, e.metaKey || e.ctrlKey);
              }}
              className="flex flex-1 items-center justify-center gap-1 rounded-md bg-[var(--brand-blue)] px-2 py-1 text-[10px] font-semibold text-white transition hover:opacity-90"
            >
              <span>进入目标拓扑</span>
              <ArrowUpRight className="h-3 w-3" />
            </button>
            <button
              type="button"
              title="在新标签页打开目标拓扑"
              onClick={(e) => {
                e.stopPropagation();
                closeNow();
                onNavigateSystem(linkedSystemId, undefined, true);
              }}
              className="lg-pill lg-press rounded-md p-1 text-[var(--text-muted)] transition hover:text-[var(--brand-blue)]"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        )}
      </ArchHoverPopover>
    </div>
  );
}

function LayerCount({ id, data }: { id: string; data: Record<string, any> }) {
  const text = <>{Number(data._childCount || 0)} 个组件</>;
  const cls = 'lg-pill shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]';
  if (!data._onToggleLayer || !data._childCount) return <span className={cls}>{text}</span>;
  const Icon = data._collapsed ? ChevronDown : ChevronUp;
  const action = (data._collapsed ? '展开' : '折叠') + (data.label || '分组');
  return (
    <button type="button" aria-label={action} aria-expanded={!data._collapsed} title={action}
      className={`${cls} nodrag nopan inline-flex items-center gap-1 hover:text-[var(--brand-blue)]`}
      onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); data._onToggleLayer(id); }}>
      {text}<Icon className="h-3 w-3" />
    </button>
  );
}

interface LayerShellConfig {
  relation: 'middleware' | 'external';
  surfaceCollapsed: string;
  surfaceExpanded: string;
  highlightClass: string;
  selectedClass: string;
  idleClass: string;
  resizerLine: string;
  resizerHandle: string;
  headerBorder: string;
  iconBoxClass: string;
  titleClass: string;
  defaultLabel: string;
  icon: typeof Layers;
}

const LAYER_SHELLS: Record<'middleware' | 'external', LayerShellConfig> = {
  middleware: {
    relation: 'middleware',
    surfaceCollapsed: 'flex flex-col justify-center bg-[var(--surface)]',
    surfaceExpanded: 'min-h-[130px] min-w-[220px] bg-[var(--brand-blue-soft)]/25',
    highlightClass: 'border-cyan-500 ring-2 ring-cyan-500 shadow-[0_0_0_5px_rgba(6,182,212,0.18)]',
    selectedClass: 'border-[var(--brand-blue)] ring-2 ring-[var(--brand-blue)]/35',
    idleClass: 'border-[var(--brand-blue)]/45',
    resizerLine: '!border-[var(--brand-blue)]',
    resizerHandle: '!h-2.5 !w-2.5 !rounded-sm !border-white !bg-[var(--brand-blue)]',
    headerBorder: 'border-b border-[var(--brand-blue)]/15 pb-1.5',
    iconBoxClass: 'bg-[var(--brand-blue)]/12 text-[var(--brand-blue)]',
    titleClass: 'text-[var(--brand-blue)]',
    defaultLabel: '中间件层',
    icon: Layers,
  },
  external: {
    relation: 'external',
    surfaceCollapsed: 'flex flex-col justify-center bg-amber-50/45 dark:bg-amber-950/20',
    surfaceExpanded: 'min-h-[130px] min-w-[220px] bg-amber-50/45 dark:bg-amber-950/20',
    highlightClass: 'border-amber-500 ring-2 ring-amber-500 shadow-[0_0_0_5px_rgba(245,158,11,0.20)]',
    selectedClass: 'border-amber-600 ring-2 ring-amber-500/35',
    idleClass: 'border-amber-500/50',
    resizerLine: '!border-amber-600',
    resizerHandle: '!h-2.5 !w-2.5 !rounded-sm !border-white !bg-amber-600',
    headerBorder: 'border-b border-amber-500/20 pb-1.5',
    iconBoxClass: 'bg-amber-500/15 text-amber-700',
    titleClass: 'text-amber-800 dark:text-amber-300',
    defaultLabel: '外部系统层',
    icon: Link2,
  },
};

function LayerGroupNode({ id, data, selected, kind }: NodeProps & { kind: 'middleware' | 'external' }) {
  const cfg = LAYER_SHELLS[kind];
  const Icon = cfg.icon;
  const d = (data || {}) as Record<string, any>;
  const canEdit = Boolean(d._canEdit && !d._collapsed);
  const desc = String(d.description || '').trim();
  const stateClass = d._diffStatus === 'added'
    ? 'border-emerald-500 ring-2 ring-emerald-500'
    : d._diffStatus === 'removed'
      ? 'border-rose-500 opacity-75 ring-2 ring-rose-500'
      : d._diffStatus === 'modified'
        ? 'border-amber-500 ring-2 ring-amber-500'
        : d._highlightRelation === cfg.relation
          ? cfg.highlightClass
          : selected
            ? cfg.selectedClass
            : cfg.idleClass;

  return (
    <div
      className={`relative h-full w-full ${d._collapsed ? cfg.surfaceCollapsed : cfg.surfaceExpanded} rounded-2xl border-2 border-dashed px-3 py-2 shadow-xs transition ${stateClass} ${d._dimmed && !d._highlightRelation ? 'opacity-45' : ''}`}
    >
      <RelationBadge relation={d._highlightRelation} />
      <NodeResizer isVisible={Boolean(selected && canEdit)} minWidth={220} minHeight={130} lineClassName={cfg.resizerLine} handleClassName={cfg.resizerHandle} />
      <NodeHandles />
      <div className={`flex items-center justify-between gap-2 ${d._collapsed ? '' : cfg.headerBorder}`}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded ${cfg.iconBoxClass}`}>
            <Icon className="h-3.5 w-3.5" />
          </span>
          <span className={`truncate text-xs font-semibold ${cfg.titleClass}`}>{d.label || cfg.defaultLabel}</span>
        </div>
        <LayerCount id={id} data={d} />
      </div>
      {desc ? <div className="mt-1 truncate text-[10px] text-[var(--text-subtle)]">{desc}</div> : null}
    </div>
  );
}

function MiddlewareLayerNode(props: NodeProps) {
  return <LayerGroupNode {...props} kind="middleware" />;
}

export function ExternalLayerNode(props: NodeProps) {
  return <LayerGroupNode {...props} kind="external" />;
}

export function ExternalSourceNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  const kindKey = (d.source_kind as ArchExternalSourceKind) || 'app';
  const st = EXTERNAL_SOURCE_KIND_STYLE[kindKey] || EXTERNAL_SOURCE_KIND_STYLE.custom;
  const Icon = kindKey === 'app' ? Smartphone : kindKey === 'institution' ? Landmark : kindKey === 'industry' ? Store : Share2;
  const desc = String(d.description || '').trim();
  return (
    <div
      style={{ borderColor: selected ? undefined : `${st.color}55` }}
      className={`lg-card-dense relative w-[168px] rounded-xl border-2 border-dashed px-2.5 py-2 shadow-sm transition ${diffRingClass(d._diffStatus)} ${relationStateClass(d._highlightRelation, d._dimmed)} ${selected ? 'ring-2 ring-[var(--brand-blue)]' : ''}`}
    >
      <NodeHandles />
      <div className="flex items-center gap-1.5">
        <span style={{ backgroundColor: st.bg, color: st.color }} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md">
          <Icon className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[9.5px] font-medium uppercase tracking-wide text-[var(--text-subtle)]">外部来源 · {st.short}</div>
          <div className="truncate text-[11.5px] font-semibold text-[var(--text)]">{d.label || st.label}</div>
        </div>
      </div>
      {desc ? (
        <div className="mt-1.5 truncate text-[10px] text-[var(--text-muted)]" title={desc}>{desc}</div>
      ) : (
        <div className="mt-1.5 truncate text-[10px] text-[var(--text-subtle)]">{st.label}</div>
      )}
    </div>
  );
}

export function DatacenterNode({ data, selected }: NodeProps) {
  const d = (data || {}) as Record<string, any>;
  const canEdit = Boolean(d._canEdit);
  const childCount = Number(d._childCount || 0);
  const roleKey = (d.role as ArchDatacenterRole) || 'primary';
  const rs = DATACENTER_ROLE_STYLE[roleKey] || DATACENTER_ROLE_STYLE.primary;
  const siteCode = String(d.site_code || '').trim();
  const desc = String(d.description || '').trim();

  return (
    <div
      style={{
        borderColor: d._diffStatus ? undefined : selected ? rs.color : rs.border,
        backgroundColor: rs.bg,
      }}
      className={`relative h-full w-full min-h-[240px] min-w-[360px] rounded-[20px] border-2 border-dashed px-4 py-3 shadow-xs transition dark:!bg-[var(--surface)]/35 ${
        d._diffStatus === 'added'
          ? 'border-emerald-500 ring-2 ring-emerald-500'
          : d._diffStatus === 'removed'
            ? 'border-rose-500 opacity-75 ring-2 ring-rose-500'
            : d._diffStatus === 'modified'
              ? 'border-amber-500 ring-2 ring-amber-500'
              : selected
                ? 'ring-2 ring-[var(--brand-blue)]/35'
                : ''
      } ${d._dimmed ? 'opacity-45' : ''}`}
    >
      <NodeResizer
        isVisible={Boolean(selected && canEdit)}
        minWidth={360}
        minHeight={240}
        lineClassName="!border-[var(--brand-blue)]"
        handleClassName="!h-2.5 !w-2.5 !rounded-sm !border-white !bg-[var(--brand-blue)]"
      />
      <NodeHandles />
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)]/70 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <span style={{ backgroundColor: `${rs.color}1c`, color: rs.color }} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg">
            <Building2 className="h-3.5 w-3.5" />
          </span>
          <span className="truncate text-[13px] font-bold tracking-tight text-[var(--text)]">{d.label || '数据中心'}</span>
          <span
            style={{ backgroundColor: `${rs.color}1a`, color: rs.color }}
            className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
          >
            {rs.label}
          </span>
          {siteCode && (
            <span className="lg-pill shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {siteCode}
            </span>
          )}
        </div>
        <span className="lg-pill shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
          {childCount} 个组件
        </span>
      </div>
      {desc ? <div className="mt-1 truncate text-[10.5px] text-[var(--text-subtle)]">{desc}</div> : null}
    </div>
  );
}

export const ARCH_NODE_TYPES = {
  external_source: ExternalSourceNode,
  domain: DomainNode,
  load_balancer: LoadBalancerNode,
  service: ServiceNode,
  host_container: HostContainerNode,
  datacenter: DatacenterNode,
  middleware_layer: MiddlewareLayerNode,
  external_layer: ExternalLayerNode,
  middleware: MiddlewareNode,
  storage: StorageNode,
  external: ExternalNode,
} as const;
