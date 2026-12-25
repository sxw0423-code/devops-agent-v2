import { MarkerType } from '@xyflow/react';
import { toast } from 'sonner';
import type {
  ArchCrossCenterKind,
  ArchDatacenterRole,
  ArchEdgeLineStyle,
  ArchEdgeLinkScope,
  ArchExternalSourceKind,
  ArchExternalSystem,
  ArchGraphEdge,
  ArchGraphNode,
  ArchLinkedSystemResolved,
  ArchNodeType,
  ArchRoutingMode,
} from '@/api/types';
import { resolveEdgeLinkScope, routeGraphEdges, type ObstacleRect } from './archRouting';
export { isAutoCrossCenterEdge, resolveEdgeLinkScope } from './archRouting';

export const ARCH_BUNDLE_DOT_RADIUS = 6;

export const ARCH_EDGE_COLOR = {
  internal: {
    static: '#d97706',
    active: '#ea580c',
    passed: '#d97706',
    waiting: '#fdba74',
    selected: '#b45309',
  },
  external: {
    static: '#00447c',
    active: '#0284c7',
    passed: '#007b84',
    waiting: '#94a3b8',
    selected: '#00447c',
  },
  cross_center: {
    static: '#7c3aed',
    active: '#9333ea',
    passed: '#6d28d9',
    waiting: '#c4b5fd',
    selected: '#5b21b6',
  },
} as const;

export const DATACENTER_ROLE_STYLE: Record<
  ArchDatacenterRole,
  { label: string; badge: string; color: string; bg: string; darkBg: string; border: string }
> = {
  primary: { label: '主中心', badge: 'Active', color: '#00447c', bg: 'rgba(234, 242, 250, 0.36)', darkBg: 'rgba(0, 68, 124, 0.14)', border: 'rgba(0, 68, 124, 0.44)' },
  active_active: { label: '同城双活', badge: 'Active-Active', color: '#007b84', bg: 'rgba(230, 245, 246, 0.36)', darkBg: 'rgba(0, 123, 132, 0.14)', border: 'rgba(0, 123, 132, 0.46)' },
  local_dr: { label: '同城灾备', badge: 'Standby', color: '#4f46e5', bg: 'rgba(238, 242, 255, 0.38)', darkBg: 'rgba(79, 70, 229, 0.14)', border: 'rgba(79, 70, 229, 0.42)' },
  remote_dr: { label: '异地灾备', badge: 'DR', color: '#475569', bg: 'rgba(241, 245, 249, 0.46)', darkBg: 'rgba(100, 116, 139, 0.14)', border: 'rgba(100, 116, 139, 0.46)' },
};

export const EXTERNAL_SOURCE_KIND_STYLE: Record<
  ArchExternalSourceKind,
  { label: string; short: string; color: string; bg: string }
> = {
  app: { label: 'APP / 客户端', short: 'APP', color: '#0284c7', bg: '#e0f2fe' },
  institution: { label: '金融机构', short: '机构', color: '#00447c', bg: '#eaf2fa' },
  industry: { label: '行业合作方', short: '行业方', color: '#007b84', bg: '#e6f5f6' },
  custom: { label: '外部来源', short: '外部来源', color: '#475569', bg: '#f1f5f9' },
};

export const CROSS_CENTER_KIND_META: Record<
  ArchCrossCenterKind,
  { label: string; defaultLineStyle: ArchEdgeLineStyle; hint: string }
> = {
  traffic: { label: '跨中心调用', defaultLineStyle: 'solid', hint: '跨中心业务访问或双活穿透路由' },
  replication: { label: '数据同步', defaultLineStyle: 'dashed', hint: '数据库 / 缓存 / 消息跨中心同步与复制' },
  failover: { label: '灾备切换', defaultLineStyle: 'dotted', hint: '故障切流或容灾演练接管路径' },
};

export function resolveEdgeDashArray(lineStyle?: ArchEdgeLineStyle): string | undefined {
  if (lineStyle === 'dashed') return '7 5';
  if (lineStyle === 'dotted') return '2 4';
  return undefined;
}

export function resolveEdgeStrokeWidth(
  rawWidth: unknown,
  fallback: number,
): number {
  const num = Number(rawWidth);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(1, Math.min(6, num));
}

export function resolveEdgeOpacity(rawOpacity: unknown): number {
  const num = Number(rawOpacity);
  if (!Number.isFinite(num)) return 1;
  return Math.max(0.15, Math.min(1, num));
}

export function isArchLayerType(type?: string): type is 'middleware_layer' | 'external_layer' {
  return type === 'middleware_layer' || type === 'external_layer';
}

export function isArchContainerType(type?: string): type is 'datacenter' | 'middleware_layer' | 'external_layer' {
  return type === 'datacenter' || type === 'middleware_layer' || type === 'external_layer';
}

export function resolveAbsolutePos(
  node: Pick<ArchGraphNode, 'id' | 'position' | 'parentId'>,
  byId: Map<string, Pick<ArchGraphNode, 'id' | 'position' | 'parentId'>>,
): { x: number; y: number } {
  let x = node.position.x;
  let y = node.position.y;
  let curParentId = node.parentId;
  const seen = new Set<string>([node.id]);
  while (curParentId && !seen.has(curParentId)) {
    seen.add(curParentId);
    const parent = byId.get(curParentId);
    if (!parent) break;
    x += parent.position.x;
    y += parent.position.y;
    curParentId = parent.parentId;
  }
  return { x, y };
}

export function resolveLayoutEdge(edge: ArchGraphEdge): ArchGraphEdge {
  const route = edge.layoutRoute;
  if (!route) return edge;
  return {
    ...edge,
    sourceHandle: route.sourceHandle,
    targetHandle: route.targetHandle,
    data: route.resetBend ? { ...edge.data, bendOffset: undefined } : edge.data,
  };
}

export function applyEdgeMarkers(
  edge: ArchGraphEdge,
  opts?: { linkScope?: ArchEdgeLinkScope },
): ArchGraphEdge & {
  type: 'arch_flow';
  markerStart?: { type: MarkerType; color: string; width: number; height: number };
  markerEnd: { type: MarkerType; color: string; width: number; height: number };
  style: { strokeWidth: number; stroke: string; strokeDasharray?: string; opacity: number };
} {
  const hasOrder = typeof edge.data?.order === 'number' && Number.isFinite(edge.data.order) && edge.data.order >= 1;
  const phase = edge.data?._flowPhase;
  const isFlowing = hasOrder && (phase === 'active' || phase === 'passed' || phase === 'waiting');
  const linkScope: ArchEdgeLinkScope = opts?.linkScope ?? (
    edge.data?._linkScope === 'cross_center'
      ? 'cross_center'
      : edge.data?._linkScope === 'external'
        ? 'external'
        : 'internal'
  );
  const palette = ARCH_EDGE_COLOR[linkScope];
  const arrowColor = !isFlowing
    ? palette.static
    : phase === 'active'
      ? palette.active
      : phase === 'waiting'
        ? palette.waiting
        : palette.passed;
  const arrow = { type: MarkerType.ArrowClosed, color: arrowColor, width: 18, height: 18 };
  const isBidi = edge.data?.direction === 'bidirectional';
  const defaultWidth = isFlowing ? (phase === 'active' ? 2.6 : 1.9) : 1.8;
  const strokeWidth = resolveEdgeStrokeWidth(edge.data?.strokeWidth, defaultWidth);
  const strokeDasharray = resolveEdgeDashArray(edge.data?.lineStyle);
  const opacity = resolveEdgeOpacity(edge.data?.opacity);
  return {
    ...edge,
    type: 'arch_flow',
    sourceHandle: edge.sourceHandle || 'bottom',
    targetHandle: edge.targetHandle || 'top',
    markerStart: isBidi ? arrow : undefined,
    markerEnd: arrow,
    data: {
      ...edge.data,
      _linkScope: linkScope,
    },
    style: {
      strokeWidth,
      stroke: arrowColor,
      ...(strokeDasharray ? { strokeDasharray } : {}),
      opacity,
    },
  };
}

export const MW_CATEGORY_STYLE: Record<string, { label: string; color: string; bg: string }> = {
  database: { label: '数据库', color: '#00447C', bg: '#EAF2FA' },
  cache: { label: '缓存', color: '#C8740A', bg: '#FEF3E2' },
  mq: { label: '消息队列', color: '#007B84', bg: '#E6F5F6' },
  coordination: { label: '注册协调', color: '#5B46A8', bg: '#F2EFFB' },
  search: { label: '搜索引擎', color: '#0E7490', bg: '#ECFEFF' },
  sync: { label: '数据同步', color: '#334155', bg: '#F1F5F9' },
  metrics: { label: '指标时序', color: '#047857', bg: '#ECFDF5' },
  lb: { label: '负载均衡', color: '#0d9488', bg: '#e6f5f6' },
  other: { label: '中间件', color: '#475569', bg: '#F1F5F9' },
};

export function uid(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

function escXml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function estimateSvgCharFactor(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code > 0x2e7f || (code >= 0xff00 && code <= 0xffef)) return 1.02;
  if (ch >= 'A' && ch <= 'Z') return 0.68;
  if (ch === ' ' || ch === '.' || ch === ':' || ch === '·' || ch === '/' || ch === '-') return 0.36;
  return 0.58;
}

export function measureSvgTextWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of String(text || '')) {
    units += estimateSvgCharFactor(ch);
  }
  return units * fontSize;
}

function truncateSvgText(text: string, maxWidthPx: number, fontSize: number): string {
  const raw = String(text || '').trim();
  if (!raw || maxWidthPx <= 0) return '';
  if (measureSvgTextWidth(raw, fontSize) <= maxWidthPx) return raw;
  const budget = Math.max(0, maxWidthPx - fontSize * 0.85);
  let used = 0;
  let out = '';
  for (const ch of raw) {
    const w = estimateSvgCharFactor(ch) * fontSize;
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return out ? `${out}…` : '…';
}

const NODE_ICON_PATHS: Record<ArchNodeType, string> = {
  external_source: '<rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" x2="12.01" y1="18" y2="18"/>',
  domain: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  load_balancer: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/>',
  service: '<path d="M12 20v2"/><path d="M12 2v2"/><path d="M17 20v2"/><path d="M17 2v2"/><path d="M2 12h2"/><path d="M2 17h2"/><path d="M2 7h2"/><path d="M20 12h2"/><path d="M20 17h2"/><path d="M20 7h2"/><path d="M7 20v2"/><path d="M7 2v2"/><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
  host_container: '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
  datacenter: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/>',
  middleware_layer: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  external_layer: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  middleware: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>',
  storage: '<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>',
  external: '<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>',
};

interface NodeExportVisual {
  kicker: string;
  title: string;
  sub: string;
  rightSub?: string;
  pillSub?: boolean;
  iconBg: string;
  iconColor: string;
  cardBg: string;
  borderColor: string;
  dashed?: boolean;
  leftAccent?: string;
}

function normalizeVmSpec(setmeal?: string): string {
  const raw = String(setmeal || '').trim();
  if (!raw) return '虚机';
  const m = raw.match(/^(\d+C\d+G)(?:\d+G)?$/i);
  return m ? m[1].toUpperCase() : raw;
}

export function formatHostSpecSummary(hosts: Array<{ setmeal?: string; resource_type?: string }>): string {
  if (!hosts.length) return '';
  const counts = new Map<string, number>();
  for (const h of hosts) {
    const spec = h.resource_type === 'container' ? '容器' : normalizeVmSpec(h.setmeal);
    counts.set(spec, (counts.get(spec) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([spec, count]) => `${spec}*${count}`)
    .join(' + ');
}

export function parseExternalList(value: string, separator: RegExp): string[] {
  return Array.from(new Set(value.split(separator).map((item) => item.trim()).filter(Boolean)));
}

export function formatExternalEndpoints(peerIps: string[], peerPorts: string[]): string[] {
  const ports = peerPorts.map((p) => String(p || '').trim()).filter(Boolean);
  const portSuffix = ports.join('/');
  return peerIps
    .map((ip) => String(ip || '').trim())
    .filter(Boolean)
    .map((addr) => {
      if (!portSuffix || /:\d+(?:\/\d+)*$/.test(addr)) return addr;
      return addr.includes(':') && !addr.startsWith('[') ? `[${addr}]:${portSuffix}` : `${addr}:${portSuffix}`;
    });
}

export function externalNodeDetails(data: ArchGraphNode['data']) {
  const ext: ArchExternalSystem | undefined = data.resolved?.external;
  const linkedSys: ArchLinkedSystemResolved | undefined = data.resolved?.linked_system;
  const peerName = String(linkedSys?.name || ext?.peer_system_name || data.label || '外部系统');
  const ips = ext?.peer_ips ?? (Array.isArray(data.peer_ips) ? data.peer_ips : []);
  const ports = ext?.peer_ports ?? (Array.isArray(data.peer_ports) ? data.peer_ports : []);
  const endpoints = formatExternalEndpoints(ips, ports);
  const services = linkedSys?.services ?? [];
  const direction = data.direction || ext?.direction;
  const directionLabel = direction === 'bidirectional' ? '双向' : direction === 'upstream' ? '上游' : direction === 'downstream' ? '下游' : '';
  const detail = [
    services.map(s => s.label + (s.missing ? '（已移除）' : '')).join('、'),
    endpoints.join('、') || (ports.length ? `端口 ${ports.join('/')}` : ''),
  ].filter(Boolean).join(' · ') || String(data.description || '');
  return { linkedSys, peerName, endpoints, services, directionLabel, detail };
}

function resolveNodeExportVisual(n: ArchGraphNode): NodeExportVisual {
  const d = (n.data || {}) as Record<string, any>;
  if (n.type === 'external_source') {
    const kindKey = (d.source_kind as ArchExternalSourceKind) || 'app';
    const st = EXTERNAL_SOURCE_KIND_STYLE[kindKey] || EXTERNAL_SOURCE_KIND_STYLE.custom;
    return {
      kicker: `外部来源 · ${st.short}`,
      title: String(d.label || st.label),
      sub: String(d.description || st.label),
      iconBg: st.bg, iconColor: st.color, cardBg: '#ffffff', borderColor: st.color, dashed: true,
    };
  }
  if (n.type === 'datacenter') {
    const roleKey = (d.role as ArchDatacenterRole) || 'primary';
    const rs = DATACENTER_ROLE_STYLE[roleKey] || DATACENTER_ROLE_STYLE.primary;
    return {
      kicker: rs.label,
      title: String(d.label || '数据中心'),
      sub: [rs.label, d.site_code].filter(Boolean).join(' · '),
      iconBg: rs.bg, iconColor: rs.color, cardBg: rs.bg, borderColor: rs.border, dashed: true,
    };
  }
  if (n.type === 'domain') {
    return {
      kicker: '域名入口',
      title: String(d.label || d.domain || '未配置域名'),
      sub: String(d.domain || '域名入口'),
      iconBg: '#eaf2fa', iconColor: '#00447c', cardBg: '#ffffff', borderColor: '#c5d2e1',
    };
  }
  if (n.type === 'load_balancer') {
    const sub = [d.domain, d.vip ? `VIP: ${d.vip}` : ''].filter(Boolean).join(' · ') || '负载均衡';
    return {
      kicker: '负载均衡',
      title: String(d.label || '负载均衡器'),
      sub,
      iconBg: '#e6f5f6', iconColor: '#007b84', cardBg: '#ffffff', borderColor: '#c5d2e1',
    };
  }
  if (n.type === 'service') {
    const resolvedHosts: Array<{ setmeal?: string; resource_type?: string }> = Array.isArray(d.resolved?.hosts) ? d.resolved.hosts : [];
    const fallbackCount = Array.isArray(d.bound_host_ids) ? d.bound_host_ids.length : 0;
    const allContainer = resolvedHosts.length > 0 && resolvedHosts.every((h) => h.resource_type === 'container');
    const specText = resolvedHosts.length > 0
      ? formatHostSpecSummary(resolvedHosts)
      : (fallbackCount > 0 ? `${allContainer ? '容器' : '虚机'}*${fallbackCount}` : '暂未绑定资源');
    return {
      kicker: '应用服务',
      title: String(d.label || '未命名服务'),
      sub: specText,
      pillSub: true,
      iconBg: '#eaf2fa', iconColor: '#00447c', cardBg: '#ffffff', borderColor: '#c5d2e1',
    };
  }
  if (n.type === 'host_container') {
    const host = d.resolved?.host;
    const isCtr = host?.resource_type === 'container';
    const svcs = Array.isArray(d.services) ? d.services.map((s: any) => s?.name).filter(Boolean) : [];
    return {
      kicker: isCtr ? '容器实例' : '宿主机混部容器',
      title: String(host?.host_name || d.label || (isCtr ? '容器实例' : '宿主机')),
      sub: isCtr ? String(host?.service_ip || svcs.join(', ') || '容器') : (svcs.length > 0 ? svcs.join(', ') : '宿主机混部'),
      iconBg: isCtr ? '#e6f5f6' : '#f1f5f9', iconColor: isCtr ? '#007b84' : '#334155', cardBg: '#ffffff', borderColor: '#c5d2e1', dashed: true,
    };
  }
  if (n.type === 'middleware') {
    const mw = d.resolved?.middleware;
    const cat = MW_CATEGORY_STYLE[mw?.category || 'other'] || MW_CATEGORY_STYLE.other;
    const epLen = Array.isArray(mw?.endpoints) ? mw.endpoints.length : 0;
    return {
      kicker: String(mw?.mw_type || 'middleware'),
      title: String(mw?.name || d.label || '中间件'),
      sub: String(mw?.display_name || mw?.architecture || '-'),
      rightSub: epLen > 0 ? `${epLen} 端点` : undefined,
      iconBg: cat.bg, iconColor: cat.color, cardBg: '#ffffff', borderColor: '#c5d2e1', leftAccent: cat.color,
    };
  }
  if (n.type === 'storage') {
    const stg = d.resolved?.storage;
    const isPvc = stg?.storage_type === 'pvc';
    return {
      kicker: isPvc ? '容器存储 PVC' : 'NFS 共享存储',
      title: String(stg?.nfs_size || d.label || (isPvc ? 'PVC 存储' : 'NFS 存储')),
      sub: String(stg?.nfs_direct_name || d.label || (isPvc ? 'PVC 存储' : 'NFS 存储')),
      iconBg: '#fffbeb', iconColor: '#b45309', cardBg: '#ffffff', borderColor: '#c5d2e1',
    };
  }
  if (n.type === 'middleware_layer') {
    return {
      kicker: '中间件层',
      title: String(d.label || '中间件层'),
      sub: String(d.description || '中间件聚合分组'),
      iconBg: '#ecfeff', iconColor: '#007b84', cardBg: 'rgba(236, 254, 255, 0.55)', borderColor: '#7dc8cf', dashed: true,
    };
  }
  if (n.type === 'external_layer') {
    return {
      kicker: '外部系统层',
      title: String(d.label || '外部系统层'),
      sub: String(d.description || '外部系统聚合分组'),
      iconBg: '#fef3c7', iconColor: '#b45309', cardBg: 'rgba(254, 243, 199, 0.42)', borderColor: '#f59e0b', dashed: true,
    };
  }
  const ext = d.resolved?.external;
  const linkedSys = d.resolved?.linked_system;
  if (d.linked_system_id || linkedSys) {
    const svcCount = Array.isArray(linkedSys?.services)
      ? linkedSys.services.length
      : Array.isArray(d.linked_service_ids)
        ? d.linked_service_ids.length
        : 0;
    return {
      kicker: linkedSys?.code ? `关联系统 · ${linkedSys.code}` : '关联系统',
      title: String(linkedSys?.name || ext?.peer_system_name || d.label || '关联系统'),
      sub: svcCount > 0 ? `已关联 ${svcCount} 个服务` : '',
      iconBg: '#eaf2fa', iconColor: '#00447c', cardBg: '#f8fbff', borderColor: '#7aa7d2', dashed: true,
    };
  }
  return {
    kicker: '外部系统',
    title: String(ext?.peer_system_name || d.label || '外部系统'),
    sub: '',
    iconBg: '#e2e8f0', iconColor: '#334155', cardBg: '#f1f5f9', borderColor: '#c5d2e1', dashed: true,
  };
}

const DEFAULT_NW = 176;
const DEFAULT_NH = 78;

function parsePositiveDim(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const num = Number.parseFloat(raw);
    return Number.isFinite(num) && num > 0 ? num : undefined;
  }
  return undefined;
}

export function resolveArchNodeSize(
  n: Pick<ArchGraphNode, 'type' | 'width' | 'height' | 'measured' | 'style'>,
  fallbackLayer: { w: number; h: number } = { w: 360, h: 210 },
): { w: number; h: number } {
  const defaultW = n.type === 'datacenter' ? 540 : isArchLayerType(n.type) ? fallbackLayer.w : DEFAULT_NW;
  const defaultH = n.type === 'datacenter' ? 360 : isArchLayerType(n.type) ? fallbackLayer.h : DEFAULT_NH;
  const w = parsePositiveDim(n.width) ?? parsePositiveDim(n.measured?.width) ?? parsePositiveDim(n.style?.width) ?? defaultW;
  const h = parsePositiveDim(n.height) ?? parsePositiveDim(n.measured?.height) ?? parsePositiveDim(n.style?.height) ?? defaultH;
  return { w, h };
}

export function resolveNodeBoxMap(nodes: ArchGraphNode[], byId = new Map(nodes.map(n => [n.id, n]))) {
  const boxes = new Map<string, ObstacleRect>();
  for (const n of nodes) {
    boxes.set(n.id, {
      id: n.id, type: n.type, parentId: n.parentId, isBackdropContainer: n.type === 'datacenter',
      ...resolveAbsolutePos(n, byId), ...resolveArchNodeSize(n),
    });
  }
  return boxes;
}

type ExportAssociations = { node: ArchGraphNode; serviceIds: string[] }[];

function buildArchSvgPayload(
  nodes: ArchGraphNode[],
  edges: ArchGraphEdge[],
  title: string,
  routingMode: ArchRoutingMode = 'bezier',
  associations: ExportAssociations = [],
): { svg: string; width: number; height: number } {
  edges = edges.map(resolveLayoutEdge);
  const pad = 60;
  const nodeById = new Map(nodes.map(n => [n.id, n]));
  const boxMap = resolveNodeBoxMap(nodes, nodeById);
  const paths = routeGraphEdges(edges, boxMap, routingMode);
  const allBoxes = Array.from(boxMap.values());
  let minX = (allBoxes.length ? Math.min(...allBoxes.map((b) => b.x)) : 0) - pad;
  let minY = (allBoxes.length ? Math.min(...allBoxes.map((b) => b.y)) : 0) - pad - 28;
  let maxX = (allBoxes.length ? Math.max(...allBoxes.map((b) => b.x + b.w)) : 640) + pad;
  let maxY = (allBoxes.length ? Math.max(...allBoxes.map((b) => b.y + b.h)) : 420) + pad;
  // An outer bypass can extend beyond the node padding. Keep it inside the export.
  for (const { points } of paths.values()) {
    for (const { x, y } of points ?? []) {
      minX = Math.min(minX, x - 16);
      minY = Math.min(minY, y - 44);
      maxX = Math.max(maxX, x + 16);
      maxY = Math.max(maxY, y + 16);
    }
  }
  const width = Math.max(680, maxX - minX);
  const panelTop = maxY - minY + 12;
  const columns = Math.max(1, Math.floor((width - 40) / 200));
  const columnWidth = (width - 40) / columns;
  const height = Math.max(440, associations.length
    ? panelTop + 55 + Math.ceil(associations.length / columns) * 62 : maxY - minY);
  // These are references from the inspector. Keep them outside the call routing graph.
  const references = associations.length ? `<g data-arch-associations="true" transform="translate(20,${panelTop})">
    <text x="0" y="14" font-size="13" font-weight="600" fill="#007b84">配置关联 · ${associations.length}</text>
    ${associations.map(({ node, serviceIds }, i) => {
      const related = serviceIds.map(id => nodeById.get(id)?.data.label || id).join('、');
      const name = resolveNodeExportVisual(node).title;
      return `<g transform="translate(${(i % columns) * columnWidth},${28 + Math.floor(i / columns) * 62})">
        <rect width="${columnWidth - 8}" height="54" rx="9" fill="#f0fafa" stroke="#87c4c7"/>
        <text x="10" y="21" font-size="12" font-weight="600" fill="#0f1c2e">${escXml(truncateSvgText(name, columnWidth - 28, 12))}</text>
        <text x="10" y="40" font-size="11" fill="#526d86">${escXml(truncateSvgText('关联 ' + related, columnWidth - 28, 11))}</text>
      </g>`;
    }).join('')}
  </g>` : '';

  const datacenterBoxes = nodes.filter((n) => n.type === 'datacenter').map((n) => {
    const b = boxMap.get(n.id)!;
    const x = b.x - minX;
    const y = b.y - minY;
    const v = resolveNodeExportVisual(n);
    const childCount = nodes.filter((c) => c.parentId === n.id).length;
    const roleKey = (n.data?.role as ArchDatacenterRole) || 'primary';
    const rs = DATACENTER_ROLE_STYLE[roleKey] || DATACENTER_ROLE_STYLE.primary;
    const siteTag = n.data?.site_code ? ` · ${n.data.site_code}` : '';
    const badgeStr = `${rs.label}${siteTag} · ${childCount} 节点`;
    const badgeW = Math.ceil(measureSvgTextWidth(badgeStr, 10.5)) + 16;
    const safeTitle = truncateSvgText(v.title, Math.max(60, b.w - 32 - badgeW), 13);
    return `<g transform="translate(${x},${y})"><rect width="${b.w}" height="${b.h}" rx="20" fill="${rs.bg}" stroke="${rs.border}" stroke-width="2" stroke-dasharray="8 5" /><text x="16" y="25" font-size="13" font-weight="700" fill="${rs.color}">${escXml(safeTitle)}</text><text x="${b.w - 16}" y="25" text-anchor="end" font-size="10.5" font-weight="600" fill="${rs.color}">${escXml(badgeStr)}</text></g>`;
  }).join('');

  const layerBoxes = nodes.filter((n) => isArchLayerType(n.type)).map((n) => {
    const b = boxMap.get(n.id)!;
    const x = b.x - minX;
    const y = b.y - minY;
    const v = resolveNodeExportVisual(n);
    const childCount = n.data?._collapsed && Number.isSafeInteger(n.data._childCount)
      ? n.data._childCount : nodes.filter((c) => c.parentId === n.id).length;
    const titleFill = n.type === 'external_layer' ? '#b45309' : '#007b84';
    const badgeStr = `${childCount} 节点`;
    const badgeW = Math.ceil(measureSvgTextWidth(badgeStr, 10)) + 14;
    const safeTitle = truncateSvgText(v.title, Math.max(50, b.w - 28 - badgeW), 11.5);
    return `<g transform="translate(${x},${y})"><rect width="${b.w}" height="${b.h}" rx="16" fill="${v.cardBg}" stroke="${v.borderColor}" stroke-width="1.6" stroke-dasharray="6 4" /><text x="14" y="22" font-size="11.5" font-weight="600" fill="${titleFill}">${escXml(safeTitle)}</text><text x="${b.w - 14}" y="22" text-anchor="end" font-size="10" font-weight="600" fill="${titleFill}">${badgeStr}</text></g>`;
  }).join('');

  const bundleBadges: string[] = [];
  const lines = edges.map((e) => {
    const route = paths.get(e.id);
    if (!route) return '';
    const { path: pathD, labelX: mx, labelY: my } = route;
    const order = typeof e.data?.order === 'number' && Number.isFinite(e.data.order) && e.data.order > 0 ? Math.round(e.data.order) : null;
    const linkScope = resolveEdgeLinkScope(e, nodeById);
    const isExt = linkScope === 'external';
    const isCross = linkScope === 'cross_center';
    const markerId = isCross ? 'arrow-cross-center' : isExt ? 'arrow-external' : 'arrow';
    const lbl = String(e.label || '').trim();
    const lblW = Math.max(36, Math.ceil(measureSvgTextWidth(lbl, 10)) + 16);
    const startAttr = e.data?.direction === 'bidirectional' ? ` marker-start="url(#${markerId})"` : '';
    const stroke = isCross
      ? (order ? ARCH_EDGE_COLOR.cross_center.active : ARCH_EDGE_COLOR.cross_center.static)
      : isExt
        ? (order ? ARCH_EDGE_COLOR.external.passed : ARCH_EDGE_COLOR.external.static)
        : (order ? ARCH_EDGE_COLOR.internal.active : ARCH_EDGE_COLOR.internal.static);
    const { bundle } = route;
    if (bundle && bundle.ids[0] === e.id) {
      bundleBadges.push(`<g data-arch-bundle="true" transform="translate(${bundle.x},${bundle.y})"><circle r="${ARCH_BUNDLE_DOT_RADIUS}" fill="${stroke}"/></g>`);
    }
    const sw = resolveEdgeStrokeWidth(e.data?.strokeWidth, 1.8);
    const op = resolveEdgeOpacity(e.data?.opacity);
    const customDash = resolveEdgeDashArray(e.data?.lineStyle);
    const dashVal = customDash ?? (order ? '7 5' : '');
    const dash = dashVal ? ` stroke-dasharray="${dashVal}"` : '';
    const opAttr = op < 1 ? ` opacity="${op}"` : '';
    const lblStroke = isCross ? '#c4b5fd' : isExt ? (order ? '#7dc8cf' : '#93c5fd') : (order ? '#f59e0b' : '#dde5ef');
    const lblFill = isCross ? '#6d28d9' : isExt ? (order ? '#007b84' : '#00447c') : (order ? '#b45309' : '#334155');
    const haloMarkup = `<path data-arch-edge-halo="true" d="${route.haloPath ?? pathD}" fill="none" stroke="#f4f7fa" stroke-width="${sw + 5.5}" stroke-linecap="round" stroke-linejoin="round" />`;
    const lblMarkup = lbl
      ? `<rect x="${+(mx - lblW / 2).toFixed(1)}" y="${+(my - 9).toFixed(1)}" width="${lblW}" height="18" rx="9" fill="#ffffff" stroke="${lblStroke}" stroke-width="1" /><text x="${+mx.toFixed(1)}" y="${+(my + 3.6).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="${lblFill}">${escXml(lbl)}</text>`
      : '';
    return `<g${opAttr}>${haloMarkup}<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}${startAttr} marker-end="url(#${markerId})" />${lblMarkup}</g>`;
  }).join('') + bundleBadges.join('');

  const cardClipDefs: string[] = [];
  const cardBoxes = nodes.filter((n) => !isArchContainerType(n.type)).map((n, cardIdx) => {
    const b = boxMap.get(n.id)!;
    const x = b.x - minX;
    const y = b.y - minY;
    const v = resolveNodeExportVisual(n);
    const iconSvg = NODE_ICON_PATHS[n.type] || NODE_ICON_PATHS.service;
    const dashAttr = v.dashed ? ' stroke-dasharray="5 3"' : '';
    const leftBar = v.leftAccent ? `<rect x="0.5" y="1" width="4" height="${Math.max(4, b.h - 2)}" rx="2" fill="${v.leftAccent}" />` : '';
    const clipId = `arch-card-clip-${cardIdx}`;
    cardClipDefs.push(`<clipPath id="${clipId}"><rect x="3" y="2" width="${Math.max(10, b.w - 6)}" height="${Math.max(10, b.h - 4)}" rx="10" /></clipPath>`);

    const padX = 10;
    const iconSize = 24;
    const textX = padX + iconSize + 6;
    const availHeaderW = Math.max(36, b.w - textX - padX);
    const safeKicker = truncateSvgText(v.kicker, availHeaderW, 9.5);
    const safeTitle = truncateSvgText(v.title, availHeaderW, 11.5);

    const colocServices: Array<{ name?: string; port?: string }> =
      n.type === 'host_container' && Array.isArray(n.data?.services) ? n.data.services : [];
    const renderColocList = colocServices.length > 0 && b.h >= 96;

    let topY: number;
    let subMarkup = '';
    if (renderColocList) {
      topY = 9;
      let curY = topY + 26 + 7;
      const rows: string[] = [];
      for (const s of colocServices) {
        if (curY + 20 > b.h - 6) break;
        const portTxt = s.port ? `:${s.port}` : '';
        const portW = portTxt ? Math.ceil(measureSvgTextWidth(portTxt, 9.5)) + 6 : 0;
        const nameTxt = truncateSvgText(String(s.name || ''), Math.max(30, b.w - padX * 2 - 14 - portW), 10);
        rows.push(
          `<rect x="${padX}" y="${curY}" width="${Math.max(24, b.w - padX * 2)}" height="20" rx="5" fill="#f8fafc" stroke="#e2e8f0" stroke-width="0.9" /><text x="${padX + 7}" y="${+(curY + 13.5).toFixed(1)}" font-size="10" font-weight="500" fill="#0f1c2e">${escXml(nameTxt)}</text>${
            portTxt ? `<text x="${b.w - padX - 6}" y="${+(curY + 13.5).toFixed(1)}" text-anchor="end" font-size="9.5" fill="#64748b">${escXml(portTxt)}</text>` : ''
          }`,
        );
        curY += 24;
      }
      subMarkup = rows.join('');
    } else if (!v.sub) {
      topY = Math.max(6, Math.round((b.h - 26) / 2));
    } else {
      const subH = v.pillSub ? (b.h >= 74 ? 21 : 18) : 14;
      const gap = Math.max(4, Math.min(8, Math.round((b.h - 26 - subH) * 0.34)));
      const contentH = 26 + gap + subH;
      topY = Math.max(6, Math.round((b.h - contentH) / 2));
      const subTopY = topY + 26 + gap;
      if (v.pillSub) {
        const pillText = truncateSvgText(v.sub, Math.max(30, b.w - padX * 2 - 14), 10);
        const pillBaselineY = +(subTopY + subH / 2 + 3.6).toFixed(1);
        subMarkup = `<rect x="${padX}" y="${subTopY}" width="${Math.max(24, b.w - padX * 2)}" height="${subH}" rx="6" fill="#f4f7fa" /><text x="${padX + 7}" y="${pillBaselineY}" font-size="10" font-weight="500" fill="#46576c">${escXml(pillText)}</text>`;
      } else {
        const subBaselineY = +(subTopY + 10.5).toFixed(1);
        const rightW = v.rightSub ? Math.ceil(measureSvgTextWidth(v.rightSub, 9.5)) + 8 : 0;
        const safeSub = truncateSvgText(v.sub, Math.max(28, b.w - padX * 2 - rightW), 10);
        subMarkup = `<text x="${padX}" y="${subBaselineY}" font-size="10" fill="#46576c">${escXml(safeSub)}</text>${
          v.rightSub ? `<text x="${b.w - padX}" y="${subBaselineY}" text-anchor="end" font-size="9.5" font-weight="500" fill="#00447c">${escXml(v.rightSub)}</text>` : ''
        }`;
      }
    }

    const iconY = topY + 1;
    const kickerY = +(topY + 9).toFixed(1);
    const titleY = +(topY + 22.5).toFixed(1);
    return `<g transform="translate(${x},${y})" filter="url(#card-shadow)"><rect width="${b.w}" height="${b.h}" rx="12" fill="${v.cardBg}" stroke="${v.borderColor}" stroke-width="1.4"${dashAttr} />${leftBar}<g clip-path="url(#${clipId})"><rect x="${padX}" y="${iconY}" width="${iconSize}" height="${iconSize}" rx="6" fill="${v.iconBg}" /><g data-icon="${escXml(n.type)}" transform="translate(${padX + 5}, ${iconY + 5}) scale(0.5833)" fill="none" stroke="${v.iconColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${iconSvg}</g><text x="${textX}" y="${kickerY}" font-size="9.5" font-weight="600" fill="#7c8ea3">${escXml(safeKicker)}</text><text x="${textX}" y="${titleY}" font-size="11.5" font-weight="600" fill="#0f1c2e">${escXml(safeTitle)}</text>${subMarkup}</g></g>`;
  }).join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="PingFang SC, Microsoft YaHei, -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif" text-rendering="geometricPrecision"><defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${ARCH_EDGE_COLOR.internal.static}" /></marker><marker id="arrow-external" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${ARCH_EDGE_COLOR.external.static}" /></marker><marker id="arrow-cross-center" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${ARCH_EDGE_COLOR.cross_center.static}" /></marker><filter id="card-shadow" x="-6%" y="-6%" width="112%" height="120%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#0f1c2e" flood-opacity="0.08" /></filter>${cardClipDefs.join('')}</defs><rect width="100%" height="100%" fill="#f4f7fa" /><text x="20" y="30" font-size="15" font-weight="700" fill="#00447c">${escXml(title)}</text>${datacenterBoxes}${layerBoxes}<g transform="translate(${-minX},${-minY})">${lines}</g>${cardBoxes}${references}</svg>`;
  return { svg, width, height };
}

export function buildArchSvgString(
  nodes: ArchGraphNode[],
  edges: ArchGraphEdge[],
  title: string,
  routingMode: ArchRoutingMode = 'bezier',
  associations?: ExportAssociations,
): string {
  return buildArchSvgPayload(nodes, edges, title, routingMode, associations).svg;
}

export function downloadTextFile(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function renderArchCanvas(
  nodes: ArchGraphNode[],
  edges: ArchGraphEdge[],
  title: string,
  routingMode: ArchRoutingMode = 'bezier',
  associations?: ExportAssociations,
): Promise<HTMLCanvasElement> {
  return new Promise((resolve, reject) => {
    const { svg: svgStr, width, height } = buildArchSvgPayload(nodes, edges, title, routingMode, associations);
    const img = new Image();
    const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      try {
        const w = width || img.naturalWidth || img.width;
        const h = height || img.naturalHeight || img.height;
        const canvas = document.createElement('canvas');
        canvas.width = w * 2;
        canvas.height = h * 2;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.scale(2, 2);
          ctx.drawImage(img, 0, 0, w, h);
        }
        resolve(canvas);
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('拓扑图 SVG 转 PNG 失败'));
    };
    img.src = url;
  });
}

export async function renderArchPngDataUrl(
  nodes: ArchGraphNode[],
  edges: ArchGraphEdge[],
  title: string,
  routingMode: ArchRoutingMode = 'bezier',
  associations?: ExportAssociations,
): Promise<string> {
  const canvas = await renderArchCanvas(nodes, edges, title, routingMode, associations);
  return canvas.toDataURL('image/png');
}

export function exportArchPng(
  nodes: ArchGraphNode[],
  edges: ArchGraphEdge[],
  title: string,
  filename: string,
  routingMode: ArchRoutingMode = 'bezier',
  associations?: ExportAssociations,
): void {
  renderArchCanvas(nodes, edges, title, routingMode, associations)
    .then((canvas) => {
      canvas.toBlob((pngBlob) => {
        if (pngBlob) {
          const pUrl = URL.createObjectURL(pngBlob);
          const a = document.createElement('a');
          a.href = pUrl;
          a.download = filename;
          a.click();
          URL.revokeObjectURL(pUrl);
        }
      }, 'image/png');
    })
    .catch(() => {
      toast.error('导出 PNG 失败，请重试');
    });
}
