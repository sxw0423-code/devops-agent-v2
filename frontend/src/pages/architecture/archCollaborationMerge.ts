import type { ArchGraphData, ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { resolveAbsolutePos } from './archMeta';

type Item = ArchGraphNode | ArchGraphEdge;
const byId = <T extends Item>(items: T[]) => new Map(items.map(item => [item.id, item]));

function key(value: unknown) {
  return JSON.stringify(value, (_, v) => !v || typeof v !== 'object' || Array.isArray(v) ? v :
    Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])));
}

function fields(item: Item) {
  return Object.fromEntries(Object.entries(item.data ?? {}).filter(([k]) => k !== 'resolved' && !k.startsWith('_')));
}

export function cleanDraft({ nodes, edges }: ArchGraphData): ArchGraphData {
  return {
    nodes: nodes.map(node => {
      const { id, type, parentId, position, width, height, style, measured, zIndex } = node;
      return { id, type, parentId, position, width, height, style, measured, zIndex, data: fields(node) };
    }),
    edges: edges.map(edge => {
      const { id, type, source, target, sourceHandle, targetHandle, label, layoutRoute } = edge;
      return { id, type, source, target, sourceHandle, targetHandle, label, layoutRoute, data: fields(edge) };
    }),
  };
}

// Coordinates are relative to the parent. Likewise, a bend belongs to a specific connection.
const placement = (n: ArchGraphNode) => ({ position: n.position, parentId: n.parentId });
const size = (n: ArchGraphNode) => ({
  width: n.width, height: n.height, styleWidth: n.style?.width, styleHeight: n.style?.height,
});
const connection = (e: ArchGraphEdge) => ({
  source: e.source, target: e.target, sourceHandle: e.sourceHandle, targetHandle: e.targetHandle,
  layoutRoute: e.layoutRoute, bendOffset: e.data?.bendOffset,
});

function content(item?: Item) {
  if (!item) return;
  return 'position' in item
    ? [item.id, item.type, placement(item), size(item), fields(item)]
    : [item.id, item.label, connection(item), fields(item)];
}

export function draftKey({ nodes, edges }: ArchGraphData): string {
  const sorted = (items: Item[]) => [...(items ?? [])].sort((a, b) => a.id.localeCompare(b.id)).map(content);
  return key([sorted(nodes), sorted(edges)]);
}

const labels: Record<string, string> = {
  label: '名称', description: '描述', note: '备注', domain: '域名', vip: '虚拟 IP', direction: '方向',
  protocol: '协议', port: '端口', order: '流量顺序', strokeWidth: '线宽', opacity: '透明度', lineStyle: '线型',
  services: '服务列表', bound_host_ids: '绑定主机', peer_ips: '对端 IP', peer_ports: '对端端口',
};
const title = (item: Item) => 'position' in item
  ? `节点「${item.data.label || item.id}」`
  : `连线「${item.label || item.source + ' → ' + item.target}」`;

const associations = ['linked_external_node_ids', 'linked_middleware_node_ids'] as const;

function preview(value: unknown) {
  const text = typeof value === 'string' ? value : key(value);
  if (!text) return '空';
  return text.length > 30 ? text.slice(0, 29) + '…' : text;
}

export function mergeDraft(
  base: ArchGraphData, local: ArchGraphData, remote: ArchGraphData, prefer: 'local' | 'remote' = 'local',
): { graph: ArchGraphData; conflicts: string[] } {
  const conflicts = new Set<string>();
  function choose<T, V>(name: string, b: T, l: T, r: T, read: (item: T) => V, format: (value: V) => string = preview): T {
    const lv = read(l), rv = read(r);
    const left = key(lv), right = key(rv);
    if (left === right) return r;
    const before = key(read(b));
    if (left === before) return r;
    if (right === before) return l;
    const show = (item: T, value: V) => !l || !r ? (item ? '保留' : '已删除') : format(value);
    conflicts.add(`${name}（本地：${show(l, lv)}，远端：${show(r, rv)}）`);
    return prefer === 'local' ? l : r;
  }

  function mergeData(b: Item, l: Item, r: Item) {
    const beforeData = fields(b), localData = fields(l), data = fields(r);
    for (const k of new Set([...Object.keys(beforeData), ...Object.keys(localData), ...Object.keys(data)])) {
      if (k === 'bendOffset' || k === 'linked_system_id' || k === 'linked_service_ids') continue;
      if (k === 'linked_external_node_ids' || k === 'linked_middleware_node_ids') {
        // Membership is independent per ID. Keep new links without resurrecting removed ones.
        const before = new Set(beforeData[k]), left = new Set(localData[k]), right = new Set(data[k]);
        const ids = [...new Set([...right, ...left])].filter(id => !before.has(id) || (left.has(id) && right.has(id)));
        if (ids.length || data[k]) data[k] = ids;
        continue;
      }
      const read = (item: Item) => (item.data as Record<string, unknown> | undefined)?.[k];
      const value = read(choose(`${title(b)}的${labels[k] ?? k}`, b, l, r, read));
      if (value === undefined) delete data[k];
      else data[k] = value;
    }
    return data;
  }

  function rows<T extends Item>(before: T[], left: T[], right: T[], combine: (b: T, l: T, r: T) => T) {
    const original = byId(before), mine = byId(left), theirs = byId(right);
    const merged = new Map<string, T>();
    for (const id of new Set([...theirs.keys(), ...mine.keys()])) {
      const b = original.get(id), l = mine.get(id), r = theirs.get(id);
      const value = b && l && r ? combine(b, l, r)
        : choose(`${title((b ?? l ?? r)!)}的${b ? '删除与修改' : '重复新增'}`, b, l, r, content);
      if (value) merged.set(id, { ...value, selected: l?.selected });
    }
    return merged;
  }

  const nodes = rows(base.nodes, local.nodes, remote.nodes, (b, l, r) => {
    const pos = choose(`${title(b)}的位置或容器`, b, l, r, placement,
      p => `(${Math.round(p.position.x)}, ${Math.round(p.position.y)}) · ${p.parentId || '顶层'}`);
    const dim = choose(`${title(b)}的尺寸`, b, l, r, size,
      d => `${d.width ?? d.styleWidth ?? '自动'} × ${d.height ?? d.styleHeight ?? '自动'}`);
    const data = mergeData(b, l, r);
    const binding = (n: ArchGraphNode) => [n.data.linked_system_id, n.data.linked_service_ids];
    const linked = choose(`${title(b)}的关联系统`, b, l, r, binding);
    for (const field of ['linked_system_id', 'linked_service_ids']) {
      if (linked.data[field] === undefined) delete data[field];
      else data[field] = linked.data[field];
    }
    const hydrated = linked === l || key(data.bound_host_ids) !== key(r.data.bound_host_ids) ? l : r;
    const sameBinding = key(binding(l)) === key(binding(r)) && key(l.data.bound_host_ids) === key(r.data.bound_host_ids);
    const resolved = hydrated.data.resolved ?? (sameBinding ? l.data.resolved : undefined);
    if (resolved) data.resolved = resolved;
    const { type } = choose(`${title(b)}的类型`, b, l, r, n => n.type);
    return { ...r, type, ...placement(pos), zIndex: pos.zIndex, width: dim.width, height: dim.height,
      style: dim.style, measured: l.measured ?? r.measured, data };
  });
  const edges = rows(base.edges, local.edges, remote.edges, (b, l, r) => {
    const route = choose(`${title(b)}的端点或走线`, b, l, r, connection,
      e => `${e.source}(${e.layoutRoute?.sourceHandle || e.sourceHandle || 'bottom'}) → ${e.target}(${e.layoutRoute?.targetHandle || e.targetHandle || 'top'}) · 折点 ${e.bendOffset ?? '自动'}`);
    const label = choose(`${title(b)}的标签`, b, l, r, e => e.label).label;
    const data = mergeData(b, l, r);
    if (route.data?.bendOffset === undefined) delete data.bendOffset;
    else data.bendOffset = route.data.bendOffset;
    return { ...route, label, data };
  });

  // A deletion can conflict with an entirely different object added by the other editor.
  const preferred = prefer === 'local' ? local : remote;
  const preferredNodes = byId(preferred.nodes), preferredEdges = byId(preferred.edges);
  const otherNodes = byId(prefer === 'local' ? remote.nodes : local.nodes);
  function retain(id: string, reason: string) {
    if (nodes.has(id)) return true;
    conflicts.add(`${reason}（节点已删除）`);
    const kept = preferredNodes.get(id);
    if (kept) nodes.set(id, { ...kept, selected: prefer === 'local' ? kept.selected : undefined });
    return Boolean(kept);
  }
  for (const [id, edge] of edges) {
    const reason = `${title(edge)}的端点`;
    if (retain(edge.source, reason) && retain(edge.target, reason)) continue;
    const fallback = preferredEdges.get(id);
    if (fallback && retain(fallback.source, reason) && retain(fallback.target, reason)) {
      edges.set(id, { ...fallback, selected: edge.selected, label: edge.label, data: { ...edge.data, bendOffset: fallback.data?.bendOffset } });
    } else edges.delete(id);
  }
  for (const [id, node] of nodes) {
    let next = node;
    if (node.parentId && !retain(node.parentId, `${title(node)}的容器`)) {
      const fallback = preferredNodes.get(id);
      const place = fallback && (!fallback.parentId || retain(fallback.parentId, `${title(node)}的容器`))
        ? placement(fallback) : { parentId: undefined, position: resolveAbsolutePos(node, otherNodes) };
      next = { ...node, ...place, zIndex: fallback?.zIndex };
    }
    for (const k of associations) {
      const ids: string[] | undefined = node.data[k];
      if (!ids?.length) continue;
      const valid = ids.filter(link => retain(link, `${title(node)}的关联`));
      if (valid.length !== ids.length) next = { ...next, data: { ...next.data, [k]: valid } };
    }
    if (next !== node) nodes.set(id, next);
  }
  const order = new Set([...remote.nodes, ...local.nodes].map(n => n.id));
  const ordered = Array.from(order).flatMap(id => nodes.get(id) ?? []);
  return { graph: { nodes: ordered, edges: [...edges.values()] }, conflicts: [...conflicts] };
}
