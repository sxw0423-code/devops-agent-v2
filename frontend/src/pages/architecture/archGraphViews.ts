import type { ArchGraphData, ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { layerGrid } from './archLayerPlacement';
import { isArchLayerType, resolveAbsolutePos, resolveArchNodeSize, resolveEdgeLinkScope, resolveNodeBoxMap } from './archMeta';

export type TraceDirection = 'up' | 'down' | 'both';
export type TraceDepth = 1 | 2 | 'all';

function layerCard(node: ArchGraphNode, count: number): ArchGraphNode {
  const size = { width: Math.min(200, resolveArchNodeSize(node).w), height: 64 };
  return {
    ...node, ...size, measured: size, style: { ...node.style, ...size },
    data: { ...node.data, _collapsed: true, _childCount: count },
  };
}

// A port chosen for the original geometry may face away from a projected endpoint.
// Keep the authored route entirely on the base graph, including manual bends.
function viewEdge(
  edge: ArchGraphEdge, byId: Map<string, ArchGraphNode>, boxes: ReturnType<typeof resolveNodeBoxMap>,
  source = edge.source, target = edge.target,
): ArchGraphEdge {
  const a = boxes.get(source)!, b = boxes.get(target)!;
  const vertical = a.y + a.h <= b.y || b.y + b.h <= a.y;
  const forward = vertical ? a.y < b.y : a.x < b.x;
  const from = vertical ? 'bottom' : 'right';
  let to = vertical ? 'top' : 'left';
  // A vertical drop to the first row inside a centre can run through its
  // heading. Approach the member from the facing side when there is room.
  const upper = forward ? a : b, lower = forward ? b : a;
  const frame = lower.parentId && boxes.get(lower.parentId);
  if (vertical && frame && frame.type === 'datacenter' && upper.y + upper.h <= frame.y) {
    const x = upper.x + upper.w / 2;
    if (x <= lower.x - 26) to = 'left';
    if (x >= lower.x + lower.w + 26) to = 'right';
  }
  const data = { ...edge.data };
  delete data.bendOffset;
  if (resolveEdgeLinkScope(edge, byId) === 'cross_center') data.linkScope = 'cross_center';
  return {
    ...edge, source, target, layoutRoute: undefined, data,
    sourceHandle: forward ? from : to, targetHandle: forward ? to : from,
  };
}

export function collapseArchitecture(graph: ArchGraphData, collapsed: ReadonlySet<string>): ArchGraphData {
  if (!collapsed.size) return graph;
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const folded = (id: string) => collapsed.has(id) && isArchLayerType(byId.get(id)?.type);
  const hidden = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const n of graph.nodes) {
    let parent = n.parentId;
    if (!parent) continue;
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
    // The outermost folded layer owns the visible endpoint of a nested child.
    const visited = new Set([n.id]);
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const container = byId.get(parent);
      if (!container) break;
      if (folded(parent)) hidden.set(n.id, parent);
      parent = container.parentId;
    }
  }
  const nodes = graph.nodes.filter(n => !hidden.has(n.id)).map(n =>
    folded(n.id) ? layerCard(n, counts.get(n.id) ?? 0) : n);
  const boxes = resolveNodeBoxMap(nodes);
  const edges: ArchGraphEdge[] = [];
  for (const e of graph.edges) {
    const source = hidden.get(e.source) ?? e.source, target = hidden.get(e.target) ?? e.target;
    if (!boxes.has(source) || !boxes.has(target)) continue;
    if (source === target && (source !== e.source || target !== e.target)) continue;
    edges.push(folded(source) || folded(target) ? viewEdge(e, byId, boxes, source, target) : e);
  }
  return { nodes, edges };
}

function layerMember(layer: ArchGraphNode['type'] | undefined, member: ArchGraphNode) {
  return layer === 'external_layer' ? member.type === 'external'
    : layer === 'middleware_layer' && (member.type === 'middleware' || member.type === 'storage');
}

function traceMembers(node: ArchGraphNode, children: Map<string, ArchGraphNode[]>) {
  const items = children.get(node.id) ?? [];
  return items.filter(child => node.type === 'datacenter' ? child.type !== 'datacenter' : layerMember(node.type, child));
}

function configuredAssociations(
  byId: Map<string, ArchGraphNode>, anchor: string, ranks: Map<string, number>, children: Map<string, ArchGraphNode[]>,
) {
  const owners = new Map<string, Set<string>>();
  const resources = new Map<string, Set<string>>();
  const source = byId.get(anchor)?.type;
  function record(id: string, related: string) {
    const parent = byId.get(id)?.parentId;
    if (ranks.has(id) || (parent && ranks.has(parent) && byId.get(parent)?.type === 'external_layer')) return;
    const set = owners.get(id) ?? new Set();
    set.add(related);
    owners.set(id, set);
  }
  function collect(serviceId: string, linked: unknown, layer: 'middleware_layer' | 'external_layer') {
    if (!Array.isArray(linked) || !linked.length) return;
    const external = layer === 'external_layer';
    const forward = ranks.has(serviceId);
    const reverse = source === layer || (external ? source === 'external' : source === 'middleware' || source === 'storage');
    if (!forward && !reverse) return;
    for (const id of linked) {
      const item = byId.get(id);
      if (!item) continue;
      if (external && item.type === layer && id === anchor) record(serviceId, anchor);
      const members = item.type === layer ? children.get(id) ?? [] : [item];
      for (const member of members) {
        if (!layerMember(layer, member)) continue;
        const refersToAnchor = reverse && (member.id === anchor || member.parentId === anchor);
        if (!external && (forward || refersToAnchor)) {
          const targets = resources.get(serviceId) ?? new Set<string>();
          targets.add(member.id);
          resources.set(serviceId, targets);
        } else if (external) {
          if (forward) record(member.id, serviceId);
          if (refersToAnchor) record(serviceId, anchor);
        }
      }
    }
  }
  for (const service of byId.values()) {
    if (service.type !== 'service') continue;
    collect(service.id, service.data.linked_middleware_node_ids, 'middleware_layer');
    collect(service.id, service.data.linked_external_node_ids, 'external_layer');
  }
  const associations = [...owners].sort(([a, left], [b, right]) =>
    Number(right.has(anchor)) - Number(left.has(anchor)) || a.localeCompare(b))
    .map(([id, ids]) => ({ node: byId.get(id)!, serviceIds: [...ids].sort() }));
  return { associations, resources };
}

// Run after the directional searches. A configured dependency never extends
// the call traversal or replaces a real edge hidden by depth or direction.
function addResourceLinks(
  resources: Map<string, Set<string>>, byId: Map<string, ArchGraphNode>, ranks: Map<string, number>,
  edges: ArchGraphEdge[], anchor: string, traced: Set<ArchGraphEdge>, children: Map<string, ArchGraphNode[]>,
) {
  const extra: ArchGraphEdge[] = [];
  if (!resources.size) return extra;
  const key = (service: string, target: string) => `${service.length}-${service}-${target}`;
  const wires = new Map<string, ArchGraphEdge[]>();
  const ids = new Set<string>();
  for (const edge of edges) {
    ids.add(edge.id);
    const { source, target } = edge;
    if (!resources.has(source) && !resources.has(target)) continue;
    const pair = resources.has(source) ? key(source, target) : key(target, source);
    const group = wires.get(pair) ?? [];
    group.push(edge);
    wires.set(pair, group);
  }
  const addedRanks = new Map<string, number>();
  const linkedMembers = new Map<string, Set<string>>();
  for (const [service, targets] of resources) {
    for (const target of targets) {
      const parent = byId.get(target)?.parentId;
      const layer = parent && byId.get(parent)?.type === 'middleware_layer' ? parent : undefined;
      const direct = wires.get(key(service, target));
      const layerWires = layer ? wires.get(key(service, layer)) : undefined;
      if (layer && layerWires && layer !== anchor) {
        const members = linkedMembers.get(layer) ?? new Set<string>();
        members.add(target);
        linkedMembers.set(layer, members);
      }
      const physical = direct ?? layerWires;
      if (physical) {
        // In reverse, the authored endpoint may be the layer of the selected
        // component, or a child of the selected layer.
        if (layer && (direct ? layer : target) === anchor && !ranks.has(service)) ranks.set(service, -1);
        for (const edge of physical) traced.add(edge);
        continue;
      }
      if (!ranks.has(service)) ranks.set(service, -1);
      if (!ranks.has(target)) {
        const rank = ranks.get(service)! + 1;
        addedRanks.set(target, Math.max(addedRanks.get(target) ?? rank, rank));
      }
      let id = `trace-mw-${key(service, target)}`;
      while (ids.has(id)) id += '-';
      ids.add(id);
      extra.push({ id, source: service, target, data: { lineStyle: 'dashed' } });
    }
  }
  for (const [id, rank] of addedRanks) ranks.set(id, rank);
  // A wire to a layer may represent just the configured subset. Preserve
  // any other directly reached members, without bringing in unrelated peers.
  for (const [layer, linked] of linkedMembers) {
    const parent = byId.get(layer)?.parentId;
    if (byId.get(anchor)?.type !== 'service' && parent && ranks.has(parent) && byId.get(parent)?.type === 'datacenter') continue;
    children.set(layer, (children.get(layer) ?? []).filter(n => linked.has(n.id) || ranks.has(n.id)));
  }
  return extra;
}

// Keep the same upstream-to-downstream order inside a centre and between centres.
function arrangeRows(cards: ArchGraphNode[], byId: Map<string, ArchGraphNode>, ranks: Map<string, number>, gap: number) {
  const rows = new Map<number, ArchGraphNode[]>();
  for (const node of cards) {
    const rank = ranks.get(node.id)!;
    const row = rows.get(rank) ?? [];
    row.push(node);
    rows.set(rank, row);
  }
  const nodes: ArchGraphNode[] = [];
  let y = 0, width = 0;
  for (const [, row] of [...rows].sort(([a], [b]) => a - b)) {
    const items = row.map(node => ({
      node, ...resolveArchNodeSize(node), x: resolveAbsolutePos(byId.get(node.id)!, byId).x,
    })).sort((a, b) => a.x - b.x || a.node.id.localeCompare(b.node.id));
    const columns = Math.max(6, Math.ceil(Math.sqrt(items.length * 1.6)));
    for (let i = 0; i < items.length; i += columns) {
      const band = items.slice(i, i + columns);
      const height = Math.max(...band.map(item => item.h));
      const span = band.reduce((sum, item) => sum + item.w + 48, -48);
      width = Math.max(width, span);
      let x = -span / 2;
      for (const { node, w, h } of band) {
        node.position = { x: Math.round(x), y: Math.round(y + (height - h) / 2) };
        x += w + 48;
        nodes.push(node);
      }
      y += height + gap;
    }
  }
  return { nodes, width, height: nodes.length ? y - gap : 0 };
}

// Add context only after traversal. Position each centre at the rank of its
// service nearest the focus, preferring upstream when distances are equal.
function serviceFrames(byId: Map<string, ArchGraphNode>, ranks: Map<string, number>) {
  const frames = new Map<string, number>();
  function include(id: string, rank: number) {
    const current = frames.get(id) ?? Infinity;
    if (Math.abs(rank) < Math.abs(current) || (Math.abs(rank) === Math.abs(current) && rank < current)) frames.set(id, rank);
  }
  for (const [id, rank] of ranks) {
    const node = byId.get(id)!;
    // A direct wire to the frame is not a call to every service in it.
    if (node.type === 'datacenter') include(id, rank);
    if (node.type === 'service' && node.parentId && byId.get(node.parentId)?.type === 'datacenter') include(node.parentId, rank);
  }
  // A directly linked component in a displayed centre needs its layer too.
  // A real call to the layer still uses the existing configured subset.
  for (const [id, rank] of ranks) {
    const node = byId.get(id)!;
    const layer = node.parentId && byId.get(node.parentId);
    if (layer && layer.parentId && frames.has(layer.parentId) && !ranks.has(layer.id) &&
      layerMember(layer.type, node)) include(layer.id, rank);
  }
  return frames;
}

function arrangeTrace(
  byId: Map<string, ArchGraphNode>, ranks: Map<string, number>, children: Map<string, ArchGraphNode[]>, serviceFocus: boolean,
) {
  const frames = serviceFocus ? serviceFrames(byId, ranks) : new Map<string, number>();
  const layoutRanks = frames.size ? new Map([...ranks, ...frames]) : ranks;
  // Measure layers before their data centre. A node reached both through
  // containment and through a real call must keep a single physical endpoint.
  const cards = new Map<string, ArchGraphNode>();
  const groups = new Map<string, ArchGraphNode[]>();
  const nested = new Set<string>();
  function prepare(original: ArchGraphNode): ArchGraphNode {
    const cached = cards.get(original.id);
    if (cached) return cached;
    let node: ArchGraphNode = { ...original, selected: false };
    const framed = frames.has(node.id);
    const peers = traceMembers(original, children).filter(n => !framed || layoutRanks.has(n.id)).map(prepare);
    const dc = original.type === 'datacenter';
    const header = (dc ? 64 : 52) + (original.data.description ? 22 : 0);
    if (framed && dc) {
      const span = arrangeRows(peers, byId, layoutRanks, 64);
      // Leave room for a centre-line call beside the name and role in the header.
      const width = Math.max(416, span.width + 48);
      const height = Math.max(240, header + span.height + 24);
      for (const peer of peers) {
        peer.position = { x: peer.position.x + width / 2, y: peer.position.y + (height + header - span.height - 24) / 2 };
      }
      node = { ...node, width, height, measured: { width, height }, style: { ...node.style, width, height } };
    } else if (peers.length) {
      // The stored node list puts containers first. Follow the authored rows
      // instead, so a resource layer below the services stays below them.
      if (dc) peers.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x || a.id.localeCompare(b.id));
      const { positions, ...size } = layerGrid(peers, header);
      if (dc) {
        size.width = Math.max(360, size.width);
        size.height = Math.max(240, size.height);
        if (peers.length === 1) {
          const { w, h } = resolveArchNodeSize(peers[0]);
          positions.set(peers[0].id, { x: (size.width - w) / 2, y: (size.height + header - h - 24) / 2 });
        }
      }
      node = { ...node, ...size, measured: size, style: { ...node.style, ...size } };
      for (const peer of peers) peer.position = positions.get(peer.id)!;
    } else if (isArchLayerType(original.type)) {
      node = layerCard(node, children.get(node.id)?.length ?? 0);
    }
    if (peers.length) {
      for (const peer of peers) nested.add(peer.id);
      groups.set(node.id, peers);
    }
    // Host containers render their service rows inline, unlike the popover-only lists.
    if (node.type === 'host_container' && !node.measured?.height && !node.height && !node.style?.height) {
      const count = Array.isArray(node.data.services) ? node.data.services.length : 0;
      node.measured = { width: node.measured?.width ?? 184, height: 84 + 30 * Math.max(1, count) };
    }
    cards.set(node.id, node);
    return node;
  }
  for (const id of layoutRanks.keys()) prepare(byId.get(id)!);
  const roots: ArchGraphNode[] = [];
  for (const id of layoutRanks.keys()) {
    if (nested.has(id)) continue;
    const node = cards.get(id)!;
    node.parentId = undefined;
    roots.push(node);
  }
  const { nodes } = arrangeRows(roots, byId, layoutRanks, 100);
  // React Flow requires each parent before its children, including nested layers.
  for (const node of nodes) {
    const members = groups.get(node.id);
    if (members) nodes.push(...members);
  }
  return nodes;
}

export function traceArchitecture(graph: ArchGraphData, anchor: string, direction: TraceDirection, depth: TraceDepth) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const children = new Map<string, ArchGraphNode[]>();
  for (const n of graph.nodes) {
    if (!n.parentId) continue;
    const list = children.get(n.parentId) ?? [];
    list.push(n);
    children.set(n.parentId, list);
  }
  const traced = new Set<ArchGraphEdge>();
  const ranks = new Map<string, number>();
  const origins = new Set<string>();
  if (byId.has(anchor)) origins.add(anchor);
  // Only an explicitly selected centre traces calls across its member ports.
  // A centre encountered en route shows its members without adding extra hops.
  if (byId.get(anchor)?.type === 'datacenter') {
    for (const id of origins) {
      for (const child of traceMembers(byId.get(id)!, children)) origins.add(child.id);
    }
  }
  for (const id of origins) ranks.set(id, 0);
  // Independent searches matter for bidirectional links: a shared neighbour
  // may lead to different nodes upstream and downstream. Never switch direction mid-path.
  function walk(sign: -1 | 1) {
    const found = new Map<string, number>();
    if (!ranks.has(anchor) || direction === (sign < 0 ? 'down' : 'up')) return new Set<string>();
    const adjacent = new Map<string, { next: string; edge: ArchGraphEdge }[]>();
    function link(from: string, next: string, edge: ArchGraphEdge) {
      const list = adjacent.get(from) ?? [];
      list.push({ next, edge });
      adjacent.set(from, list);
    }
    for (const e of graph.edges) {
      if (!byId.has(e.source) || !byId.has(e.target)) continue;
      const from = sign > 0 ? e.source : e.target;
      const to = sign > 0 ? e.target : e.source;
      link(from, to, e);
      if (e.data?.direction === 'bidirectional') link(to, from, e);
    }
    const queue = [...origins];
    for (const id of queue) found.set(id, 0);
    for (const id of queue) {
      const step = found.get(id)! + 1;
      if (depth !== 'all' && step > depth) continue;
      for (const { next, edge } of adjacent.get(id) ?? []) {
        if (!found.has(next)) {
          found.set(next, step);
          queue.push(next);
          if (Math.abs(ranks.get(next) ?? Infinity) > step) ranks.set(next, step * sign);
        }
        if (found.get(next) === step || (step === 1 && next !== id && origins.has(next))) traced.add(edge);
      }
    }
    for (const id of origins) found.delete(id);
    return new Set(found.keys());
  }
  const upstreamIds = walk(-1), downstreamIds = walk(1);
  const { associations, resources } = configuredAssociations(byId, anchor, ranks, children);
  const extra = addResourceLinks(resources, byId, ranks, graph.edges, anchor, traced, children);
  const nodes = arrangeTrace(byId, ranks, children, byId.get(anchor)?.type === 'service');
  const boxes = resolveNodeBoxMap(nodes);
  // When inspecting one member, show the layer's wire on that member. A
  // separate layer frame here would route incoming calls across its header.
  const parent = byId.get(anchor)?.parentId;
  const endpoint = (id: string) => id === parent && !boxes.has(id) && byId.get(id)?.type === 'middleware_layer' ? anchor : id;
  const edges: ArchGraphEdge[] = [];
  for (const e of graph.edges) {
    if (!traced.has(e)) continue;
    const source = endpoint(e.source), target = endpoint(e.target);
    if (boxes.has(source) && boxes.has(target)) edges.push(viewEdge(e, byId, boxes, source, target));
  }
  for (const e of extra) edges.push(viewEdge(e, byId, boxes));
  return {
    graph: { nodes, edges }, associations: associations.filter(({ node }) => !boxes.has(node.id)),
    upstreamIds, downstreamIds, associationEdgeCount: extra.length,
  };
}
