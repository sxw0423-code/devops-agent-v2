import type { ArchGraphNode } from '@/api/types';
import { resolveArchNodeSize } from './archMeta';

// A drop on a folded layer only identifies the destination. Find space inside
// its original bounds without using the small card's coordinates.
export function freeLayerSlot(layer: ArchGraphNode, child: ArchGraphNode, siblings: ArchGraphNode[]) {
  const size = resolveArchNodeSize(child);
  const inner = resolveArchNodeSize(layer).w - 40;
  const top = (layer.type === 'datacenter' ? 64 : 50) + (layer.data.description ? 22 : 0);
  const rects = siblings.map(n => ({ ...n.position, ...resolveArchNodeSize(n) }));
  const ys = new Set([top, ...rects.map(n => Math.max(top, n.y + n.h + 16))]);
  for (const y of [...ys].sort((a, b) => a - b)) {
    let x = 16;
    const row = rects.filter(r => r.y + r.h + 16 > y && r.y < y + size.h + 16);
    for (const r of row.sort((a, b) => a.x - b.x)) {
      if (x + size.w + 16 <= r.x) break;
      x = Math.max(x, r.x + r.w + 16);
    }
    if (x === 16 || x + size.w <= 16 + inner) return { x, y };
  }
  return { x: 16, y: Math.max(...ys) };
}

export function layerGrid(members: ArchGraphNode[], header = 52) {
  const columns = Math.max(1, Math.ceil(Math.sqrt(members.length)));
  const sizes = members.map(n => resolveArchNodeSize(n));
  const cellW = Math.max(0, ...sizes.map(s => s.w)) + 24;
  const cellH = Math.max(0, ...sizes.map(s => s.h)) + 24;
  const width = Math.max(220, columns * cellW + 16);
  const height = Math.max(130, Math.ceil(members.length / columns) * cellH + header);
  const positions = new Map(members.map((n, i) => [n.id, {
    x: 20 + (i % columns) * cellW, y: header + Math.floor(i / columns) * cellH,
  }]));
  return { width, height, positions };
}

// Splitting is an explicit structural edit. Keep physical edge endpoints and
// direct references intact. A whole-layer association must cover both layers.
export function splitMiddlewareLayer(nodes: ArchGraphNode[], id: string, ids: string[], newId: string) {
  const source = nodes.find(n => n.id === id && n.type === 'middleware_layer');
  const move = new Set(ids);
  const children = nodes.filter(n => n.parentId === id);
  const chosen = children.filter(n => move.has(n.id) && (n.type === 'middleware' || n.type === 'storage'));
  if (!source || !chosen.length || chosen.length !== move.size || chosen.length === children.length ||
      nodes.some(n => n.id === newId)) return nodes;

  const { width, height, positions } = layerGrid(chosen);
  const parent = source.parentId && nodes.find(n => n.id === source.parentId);
  const siblings = nodes.filter(n => n.parentId === source.parentId);
  const names = new Set(siblings.map(n => n.data.label));
  let suffix = 2;
  const base = source.data.label || '中间件层';
  while (names.has(`${base} · ${suffix}`)) suffix++;
  const size = resolveArchNodeSize(source);
  const position = { x: source.position.x, y: source.position.y + size.h + 40 };
  const layer: ArchGraphNode = {
    id: newId, type: 'middleware_layer', parentId: source.parentId,
    position, width, height, style: { width, height }, selected: true,
    data: { label: `${base} · ${suffix}` },
  };
  if (parent) {
    layer.position = freeLayerSlot(parent, layer, siblings);
  } else {
    // Fill a gap in the same row before pushing the new layer past other rows.
    const boxes = siblings.map(n => ({ ...n.position, ...resolveArchNodeSize(n) }));
    const left = Math.min(...boxes.map(b => b.x)), right = Math.max(...boxes.map(b => b.x + b.w));
    const overlaps = (b: typeof boxes[number], x: number, y: number) =>
      x + width + 32 > b.x && x < b.x + b.w + 32 && y + height + 32 > b.y && y < b.y + b.h + 32;
    const slot = [source.position.x + size.w + 40, source.position.x - width - 40]
      .find(x => x >= left && x + width <= right && !boxes.some(b => overlaps(b, x, source.position.y)));
    if (slot !== undefined) {
      layer.position = { x: slot, y: source.position.y };
    } else {
      for (const b of boxes.sort((a, b) => a.y - b.y)) {
        if (overlaps(b, position.x, position.y)) position.y = b.y + b.h + 40;
      }
    }
  }
  const next = nodes.map(node => {
    const n = node.selected ? { ...node, selected: false } : node;
    const pos = positions.get(n.id);
    if (pos) return { ...n, parentId: newId, position: pos };
    if (parent && n.id === parent.id) {
      const parentSize = resolveArchNodeSize(parent);
      const frame = {
        width: Math.max(parentSize.w, layer.position.x + width + 24),
        height: Math.max(parentSize.h, layer.position.y + height + 24),
      };
      return { ...n, ...frame, style: { ...n.style, ...frame } };
    }
    const linked = n.data.linked_middleware_node_ids;
    if (n.type === 'service' && Array.isArray(linked) && linked.includes(id)) {
      return { ...n, data: { ...n.data, linked_middleware_node_ids: [...linked, newId] } };
    }
    return n;
  });
  next.splice(nodes.indexOf(source) + 1, 0, layer);
  return next;
}
