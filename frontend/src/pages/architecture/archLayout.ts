import ELK, { type ELK as LayoutEngine } from 'elkjs/lib/elk.bundled.js';
import type { ArchGraphData, ArchGraphEdge, ArchGraphNode, ArchRoutingMode } from '@/api/types';
import { isArchContainerType, resolveArchNodeSize, resolveLayoutEdge, resolveNodeBoxMap } from './archMeta';
import { alignBundlePorts, optimizeLayoutEdges, refineLongRoutes, scoreLayoutEdges } from './archLayoutRouting';
import { bundleSignature } from './archRouting';
import { callerGaps, regionCenters } from './archLayoutRegions';

export interface LayoutRequest extends ArchGraphData {
  routingMode: ArchRoutingMode;
  edgesOnly: boolean;
}

type Link = { source: string; target: string; signature?: string; extra: number };
type Placement = 'nearest' | 'longest' | 'regions' | 'channels' | 'DOWN' | 'RIGHT';
const siblingGap = 48;
const isResource = (n: ArchGraphNode) => n.type === 'middleware' || n.type === 'storage' || n.type === 'middleware_layer' ||
  n.type === 'external' || n.type === 'external_layer';
const headerHeight = (node: ArchGraphNode) =>
  (node.type === 'datacenter' ? 60 : 48) + (node.data.description ? 20 : 0);

// Project each connection onto siblings at its lowest common ancestor. A cross-centre
// call can order whole centres, but must never take a service out of its parent.
function groupGraph(nodes: ArchGraphNode[], edges: ArchGraphEdge[]) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const groups = new Map<string, string[]>();
  const paths = new Map<string, string[]>();
  const entryRank = new Map<string, number>();
  const owners = new Map<string, Set<string>>();
  for (const node of nodes) {
    const siblings = groups.get(node.parentId || '') ?? [];
    siblings.push(node.id);
    groups.set(node.parentId || '', siblings);
    const path = [node.id];
    let parent = node.parentId;
    while (parent) {
      const container = byId.get(parent);
      if (!container || !isArchContainerType(container.type) || path.includes(parent)) {
        throw new Error('请先检查画布中的容器归属');
      }
      path.unshift(parent);
      parent = container.parentId;
    }
    paths.set(node.id, path);
    // Keep a domain inside its data centre and promote the whole branch at the outer level.
    if (node.type === 'domain') {
      for (const id of path) entryRank.set(id, id === node.id ? 2 : 1);
    }
    if (node.type === 'external_source' || (node.type === 'external' && node.data.direction === 'upstream')) {
      const layer = node.parentId && byId.get(node.parentId);
      entryRank.set(layer && layer.type === 'external_layer' ? layer.id : node.id, 0.5);
    }
  }
  const boxes = resolveNodeBoxMap(nodes, byId);
  const links = new Map<string, Link[]>();
  function connect(from: string, to: string, edge?: ArchGraphEdge) {
    const a = paths.get(from);
    const b = paths.get(to);
    if (!a || !b) return;
    let i = 0;
    while (a[i] && a[i] === b[i]) i++;
    if (!a[i] || !b[i]) return;
    const source = a[i], target = b[i];
    // Resource references only pull an unconnected resource towards its owners.
    // They must not create a link between centres or change business ranks.
    if (!edge) {
      if (!isResource(byId.get(target)!)) return;
      const refs = owners.get(target) ?? new Set<string>();
      refs.add(source);
      owners.set(target, refs);
      return;
    }
    const scope = a[i - 1] || '';
    const list = links.get(scope) ?? [];
    const existing = list.find(l => l.source === source && l.target === target);
    if (existing) existing.extra++;
    else {
      // Prior automatic port choices must not affect logical ranks or spacing.
      const signature = from === source && to === target ? bundleSignature(edge, boxes) : undefined;
      list.push({ source, target, signature, extra: 0 });
      links.set(scope, list);
    }
  }
  for (const edge of edges) {
    if (edge.data?.crossCenterKind === 'replication' || edge.data?.crossCenterKind === 'failover') continue;
    connect(edge.source, edge.target, edge);
  }
  // Inspector associations affect placement only. They are never added to the saved edges.
  for (const n of nodes) {
    if (n.type !== 'service') continue;
    for (const refs of [n.data.linked_middleware_node_ids, n.data.linked_external_node_ids]) {
      if (!Array.isArray(refs)) continue;
      for (const ref of refs) connect(n.id, ref);
    }
  }
  // A resource with a physical call belongs to the normal routing graph.
  for (const calls of links.values()) for (const l of calls) {
    owners.delete(l.source);
    owners.delete(l.target);
  }
  // Only search additional arrangements where independent branches can
  // converge. Keep the simple fan, a single chain and resource shelves cheap.
  const regional = new Map<string, { roots: string[]; shared: string[][] }>();
  for (const [id, calls] of links) {
    const targets = new Set(calls.filter(l => !entryRank.has(l.source)).map(l => l.target));
    const roots = new Set<string>(), consumers = new Map<string, string[]>();
    let fanOut = false;
    for (const { source, target } of calls) {
      const type = byId.get(source)!.type;
      if (targets.has(source) || entryRank.has(source) || (type !== 'load_balancer' && type !== 'service')) continue;
      if (byId.get(target)!.type !== 'service') continue;
      if (roots.has(source)) fanOut = true;
      roots.add(source);
      const callers = consumers.get(target) ?? [];
      callers.push(source);
      consumers.set(target, callers);
    }
    const shared = [...consumers.values()].filter(ids => ids.length > 1);
    if (fanOut && shared.length) regional.set(id, { roots: [...roots], shared });
  }
  return { groups, links, entryRank, owners, regional };
}

// Reserve independent channels for incompatible styles, parallel edges and
// distinct endpoints. A fan-in or fan-out can share one trunk.
function spacing(calls: Link[]) {
  const out = new Set<string>(), into = new Set<string>();
  let dedicated = 0;
  for (const l of calls) {
    dedicated += l.extra;
    if (l.signature) {
      out.add(l.source + ':' + l.signature);
      into.add(l.target + ':' + l.signature);
    } else dedicated++;
  }
  const trunks = dedicated + Math.min(out.size, into.size);
  return { across: siblingGap + Math.min(40, trunks * 2), along: 80 + Math.min(160, Math.max(0, trunks - 3) * 10) };
}

function grid(nodes: ArchGraphNode[], startY: number, availableWidth: number) {
  if (!nodes.length) return;
  const gap = 40;
  const sizes = nodes.map(n => resolveArchNodeSize(n));
  const colWidth = Math.max(...sizes.map(s => s.w)) + gap;
  const rowHeight = Math.max(...sizes.map(s => s.h)) + gap;
  const columns = Math.min(Math.ceil(Math.sqrt(nodes.length * 1.6)), Math.max(1,
    Math.floor((availableWidth + gap) / colWidth), Math.ceil(Math.sqrt(nodes.length * rowHeight * 1.55 / colWidth))));
  nodes.forEach((n, i) => {
    n.position = { x: (i % columns) * colWidth, y: startY + Math.floor(i / columns) * rowHeight };
  });
}

function bounds(nodes: ArchGraphNode[]) {
  let right = -Infinity, bottom = -Infinity, left = Infinity, top = Infinity;
  for (const n of nodes) {
    const { w, h } = resolveArchNodeSize(n);
    left = Math.min(left, n.position.x);
    top = Math.min(top, n.position.y);
    right = Math.max(right, n.position.x + w);
    bottom = Math.max(bottom, n.position.y + h);
  }
  return { width: right - left, height: bottom - top, left, top };
}

const centerX = (n: ArchGraphNode) => n.position.x + resolveArchNodeSize(n).w / 2;
const mean = (nodes: ArchGraphNode[]) => nodes.reduce((sum, n) => sum + centerX(n), 0) / nodes.length;

// Each node wants to sit under its callers. Pool adjacent overlaps and centre
// the whole cluster on those targets instead of pushing every sibling right.
function centerRow(row: ArchGraphNode[], target: (n: ArchGraphNode) => number, y: number, gap: number, limit?: number) {
  const blocks: { start: number; total: number; count: number }[] = [];
  const items = row.map(n => ({ n, x: target(n), ...resolveArchNodeSize(n) })).sort((a, b) => a.x - b.x);
  let width = -gap;
  items.forEach(({ x, w }, i) => {
    const pool = { start: i, total: x - (width + gap + w / 2), count: 1 };
    while (blocks.length) {
      const left = blocks[blocks.length - 1];
      if (left.total / left.count <= pool.total / pool.count) break;
      blocks.pop();
      pool.total += left.total;
      pool.count += left.count;
      pool.start = left.start;
    }
    blocks.push(pool);
    width += gap + w;
  });
  let offset = 0;
  for (const block of blocks) {
    const origin = block.total / block.count;
    const x = Math.round(limit === undefined ? origin : Math.max(0, Math.min(origin, limit - width)));
    for (let i = block.start; i < block.start + block.count; i++) {
      const { n, w, h } = items[i];
      n.position = { x: offset + x, y: limit === undefined ? Math.round(y - h / 2) : y };
      offset += w + gap;
    }
  }
}

// Count just the active services. A tall stack of resource layers below them
// must not disguise a single, excessively wide row of applications.
const serviceColumns = (count: number) => Math.max(4, Math.ceil(Math.sqrt(count * 3)));

// Reserve the widest tier of each gateway's private subtree. Shared services
// don't belong to a single branch and will be centred between their callers.
function branchCenters(rows: ArchGraphNode[][], upstream: Map<string, string[]>, entries: Map<string, number>, gap: number) {
  const branch = new Map<string, string>();
  const widths = new Map<string, number>();
  for (const [level, row] of rows.entries()) {
    const span = new Map<string, number>();
    for (const n of row) {
      const parents = upstream.get(n.id) ?? [];
      const direct = n.type === 'service' && parents.length === 1 && entries.has(parents[0]);
      let root = direct ? parents[0] : n.id;
      if (!direct && level > 0) {
        const inherited = branch.get(parents[0]);
        if (!inherited || parents.some(id => branch.get(id) !== inherited)) continue;
        root = inherited;
      }
      branch.set(n.id, root);
      const width = (span.get(root) ?? 0) + resolveArchNodeSize(n).w + gap;
      span.set(root, width);
      widths.set(root, Math.max(width, widths.get(root) ?? 0));
    }
  }
  const centers = new Map<string, number>();
  let x = 0;
  for (const [id, width] of widths) {
    centers.set(id, x + width / 2);
    x += width;
  }
  return (id: string) => centers.get(branch.get(id) ?? id);
}

// Assign logical ranks from the entrance, not from coordinates. Defer genuine
// cycles and very wide fan-outs to the ELK candidate.
function alignBranches(nodes: ArchGraphNode[], calls: Link[], byId: Map<string, ArchGraphNode>, entryRank: Map<string, number>, placement: Placement) {
  const nearest = placement === 'nearest';
  const rank = new Map<string, number>();
  const rows: ArchGraphNode[][] = [];
  const upstream = new Map<string, string[]>();
  const outgoing = new Map<string, number>();
  const columns = serviceColumns(nodes.filter(n => n.type === 'service').length);
  for (const { source, target } of calls) {
    const refs = upstream.get(target) ?? [];
    refs.push(source);
    upstream.set(target, refs);
    outgoing.set(source, (outgoing.get(source) ?? 0) + 1);
  }
  for (const n of nodes) if (entryRank.has(n.id)) rank.set(n.id, -1);
  while (rank.size < nodes.length) {
    let row = nodes.filter(n => {
      if (rank.has(n.id)) return false;
      const refs = upstream.get(n.id);
      return !refs || (nearest ? refs.some(id => rank.has(id)) : refs.every(id => rank.has(id)));
    });
    if (!row.length) return false;
    const terminal = row.every(n => n.type === 'service' && !outgoing.has(n.id));
    if ((nearest || !terminal) && row.length > Math.max(16, Math.ceil(Math.sqrt(nodes.length) * 1.6))) return false;
    // Give each caller a turn before adding more siblings. Prefer services
    // that unlock a downstream chain, then fill spare space with leaves.
    const services = row.filter(n => n.type === 'service');
    if (!nearest && services.length > columns) {
      const used = new Map<string, number>();
      const order = new Map<string, number>();
      const load = (id: string) => used.get(id) ?? 0;
      for (const n of services.slice().sort((a, b) => (outgoing.get(b.id) ?? 0) - (outgoing.get(a.id) ?? 0))) {
        const parent = upstream.get(n.id)?.reduce((a, b) => load(a) <= load(b) ? a : b) ?? n.id;
        order.set(n.id, load(parent));
        used.set(parent, load(parent) + 1);
      }
      const capacity = terminal ? Math.ceil(services.length / Math.ceil(services.length / columns)) : columns;
      const deferred = new Set(services.sort((a, b) => order.get(a.id)! - order.get(b.id)!).slice(capacity));
      row = row.filter(n => !deferred.has(n));
    }
    for (const n of row) rank.set(n.id, rows.length);
    rows.push(row);
  }
  for (const n of nodes) if (entryRank.has(n.id)) n.position = { x: 0, y: 0 };
  const regions = (placement === 'regions' || placement === 'channels') && rows.length > 1
    ? regionCenters(rows, upstream, placement === 'channels') : undefined;
  const branchCenter = nearest || regions ? undefined : branchCenters(rows, upstream, entryRank, spacing(calls).across);
  let y = 0;
  for (const [level, row] of rows.entries()) {
    const incoming = calls.filter(l => rank.get(l.source)! < level && rank.get(l.target)! >= level);
    const { across, along } = spacing(incoming);
    const h = Math.max(...row.map(n => resolveArchNodeSize(n).h));
    if (y) y += regions ? Math.min(120, along) : along;
    centerRow(row, n => {
      if (regions?.has(n.id)) return regions.get(n.id)!;
      const parents = incoming.filter(l => l.target === n.id && rank.get(l.source)! >= 0).map(l => byId.get(l.source)!);
      return parents.length ? mean(parents) : branchCenter?.(n.id) ?? 0;
    }, y + h / 2, across);
    y += h;
  }
  // Align each gateway with its actual branch, including branches that were
  // shifted outwards to make room for a wider neighbouring fan-out.
  if (nearest && rows.length > 1) {
    const h = Math.max(...rows[0].map(n => resolveArchNodeSize(n).h));
    centerRow(rows[0], n => {
      const direct = calls.filter(l => l.source === n.id && rank.get(l.target) === 1).map(l => byId.get(l.target)!);
      return direct.length ? mean(direct) : centerX(n);
    }, h / 2, spacing(calls).across);
  }
  return true;
}

// Arrange references in shelves below the main topology. A shared resource
// sits between its consumers. Isolated resources come last on a compact grid.
function placeResources(resources: ArchGraphNode[], body: ArchGraphNode[], owners: Map<string, Set<string>>, byId: Map<string, ArchGraphNode>) {
  if (!resources.length) return;
  const area = body.length ? bounds(body) : { width: 0, height: 0 };
  const attached = resources.filter(n => owners.has(n.id));
  const gap = 40;
  let y = body.length ? area.height + 80 : 0;
  if (attached.length) {
    const target = (n: ArchGraphNode) => mean([...owners.get(n.id)!].map(id => byId.get(id)!));
    const sizes = attached.map(n => resolveArchNodeSize(n));
    const h = Math.max(...sizes.map(s => s.h)), w = Math.max(...sizes.map(s => s.w));
    const columns = Math.ceil(Math.sqrt(attached.length * 1.6));
    const limit = Math.max(area.width, Math.ceil(Math.sqrt(attached.length * h / w)) * (w + gap));
    const span = sizes.reduce((total, s) => total + s.w + gap, 0);
    const rowCount = Math.max(Math.ceil(attached.length / columns), Math.ceil(span / (limit + gap)));
    const shelves = Array.from({ length: rowCount }, (): ArchGraphNode[] => []);
    const perRow = Math.ceil(attached.length / rowCount);
    const aligned = rowCount > 1 && perRow * (w + gap) <= area.width + gap;
    if (aligned) {
      // Put similarly tall layers on one shelf. Otherwise one large layer
      // per row leaves holes the size of several services between the rows.
      attached.sort((a, b) => resolveArchNodeSize(b).h - resolveArchNodeSize(a).h || target(a) - target(b));
      attached.forEach((n, i) => shelves[Math.floor(i / perRow)].push(n));
    } else {
      // Interleave by consumer position when unequal widths need tighter packing.
      attached.sort((a, b) => target(a) - target(b)).forEach((n, i) => shelves[i % rowCount].push(n));
    }
    for (const row of shelves) {
      if (!row.length) continue;
      if (aligned) {
        row.sort((a, b) => target(a) - target(b));
        row.forEach((n, i) => {
          const x = (i + 0.5) * area.width / row.length;
          n.position = { x: Math.round(x - resolveArchNodeSize(n).w / 2), y };
        });
      } else centerRow(row, target, y, gap, area.width);
      y += Math.max(...row.map(n => resolveArchNodeSize(n).h)) + gap;
    }
  }
  grid(resources.filter(n => !owners.has(n.id)), y, area.width);
}

// A return edge or a disconnected component can put the entry below its callers.
// Reserve a row above the rest, ordered by the centres of its downstream branches.
function pinEntryRow(row: ArchGraphNode[], rest: ArchGraphNode[], calls: Link[], owners: Map<string, Set<string>>) {
  const box = rest.length ? bounds(rest) : { width: 0, left: 0, top: 0 };
  const entries = row.map(node => ({ node, ...resolveArchNodeSize(node) }));
  const width = Math.max(entries.reduce((sum, n) => sum + n.w + siblingGap, -siblingGap), box.width);
  const offset = Math.round((width - box.width) / 2) - box.left;
  const targets = new Set(row.map(n => n.id));
  const top = Math.max(...entries.map(n => n.h)) + spacing(calls.filter(c => targets.has(c.source))).along - box.top;
  const centers = new Map<string, number>();
  for (const n of rest) {
    n.position = { x: n.position.x + offset, y: n.position.y + top };
    centers.set(n.id, n.position.x + resolveArchNodeSize(n).w / 2);
  }
  // A wide external layer can overhang its narrower gateway. Expand the
  // bounds instead of introducing two extra bends just to line up the edges.
  centerRow(row, node => {
    const downstream = calls.filter(l => l.source === node.id).map(l => l.target);
    const refs = (downstream.length ? downstream : [...owners.get(node.id) ?? []]).filter(id => centers.has(id));
    return refs.length ? refs.reduce((sum, id) => sum + centers.get(id)!, 0) / refs.length : width / 2;
  }, 0, siblingGap);
  for (const node of row) node.position.y = 0;
  const shift = Math.max(0, -bounds(row).left);
  if (shift) for (const node of [...row, ...rest]) node.position.x += shift;
}

// Keep ELK's sibling order, but wrap very wide fan-outs into multiple rows.
// Otherwise one gateway with 100 children can make the canvas 20,000px wide.
function wrapLayers(nodes: ArchGraphNode[], vertical: boolean, alongGap: number, calls: Link[]) {
  const sizes = nodes.map(n => resolveArchNodeSize(n));
  const widths = Math.max(...sizes.map(s => s.w)) + 88;
  const heights = Math.max(...sizes.map(s => s.h)) + Math.min(144, Math.max(96, alongGap));
  const [across, along] = vertical ? [widths, heights] : [heights, widths];
  const ratio = vertical ? 1.6 : 1 / 1.6;
  const limit = Math.ceil(Math.sqrt(ratio * nodes.length * along / across));
  const layers = new Map<number, ArchGraphNode[]>();
  for (const n of nodes) {
    const rank = vertical ? n.position.y : n.position.x;
    const row = layers.get(rank) ?? [];
    row.push(n);
    layers.set(rank, row);
  }
  if (![...layers.values()].some(row => row.length > limit)) return;
  const sink = new Map<string, string | null>();
  for (const { source, target } of calls) sink.set(source, sink.has(source) ? null : target);
  let start = 0;
  for (const [, row] of [...layers].sort(([a], [b]) => a - b)) {
    row.sort((a, b) => vertical ? a.position.x - b.position.x : a.position.y - b.position.y);
    // Offset two rows of callers by half a cell so lines from the upper
    // row have a clear run between lower cards to the shared junction.
    const target = sink.get(row[0].id);
    const stagger = vertical && row.length > limit && row.length <= 2 * serviceColumns(nodes.length) &&
      target && row.every(n => sink.get(n.id) === target);
    const rows = stagger ? 2 : Math.ceil(row.length / limit);
    const columns = Math.ceil(row.length / rows);
    row.forEach((n, i) => {
      // Consecutive siblings have similar callers. Keep them in one column.
      const offset = stagger ? (i % 2 ? 0.25 : -0.25) : 0;
      const x = Math.round(((limit - columns) / 2 + Math.floor(i / rows) + offset) * across);
      const y = start + (i % rows) * along;
      n.position = vertical ? { x, y } : { x: y, y: x };
    });
    start += rows * along + (stagger ? 136 : 48);
  }
}

async function arrange(
  nodes: ArchGraphNode[], { groups, links, entryRank, owners, regional }: ReturnType<typeof groupGraph>, elk: LayoutEngine,
  placement: Placement,
) {
  const result = nodes.map(n => ({ ...n }));
  const byId = new Map(result.map(n => [n.id, n]));
  async function layoutScope(parent?: ArchGraphNode) {
    const id = parent?.id || '';
    const children = groups.get(id)?.map(key => byId.get(key)!);
    if (!children?.length) return;
    for (const child of children) {
      if (isArchContainerType(child.type)) await layoutScope(child);
    }
    const calls = links.get(id) || [];
    const connected = new Set(calls.flatMap(l => [l.source, l.target]));
    const active = children.filter(n => connected.has(n.id));
    let area = { width: 0, height: 0 };
    const branch = placement !== 'DOWN' && placement !== 'RIGHT';
    const style = !regional.has(id) && (placement === 'regions' || placement === 'channels') ? 'longest' : placement;
    if (active.length && !(branch && alignBranches(active, calls, byId, entryRank, style))) {
      const direction = placement === 'RIGHT' ? 'RIGHT' : 'DOWN';
      const { across, along } = spacing(calls);
      const graph = await elk.layout({
        id: 'root',
        layoutOptions: {
          'elk.algorithm': 'layered',
          'elk.direction': direction,
          'elk.layered.nodePlacement.strategy': placement === 'nearest' || placement === 'DOWN' ? 'NETWORK_SIMPLEX' : 'BRANDES_KOEPF',
          'elk.padding': '[top=0,left=0,bottom=0,right=0]',
          'elk.spacing.nodeNode': String(across),
          'elk.layered.spacing.nodeNodeBetweenLayers': String(along),
          'elk.spacing.componentComponent': '84',
          'elk.layered.nodePlacement.favorStraightEdges': 'true',
        },
        children: active.map(n => {
          const { w, h } = resolveArchNodeSize(n);
          return { id: 'n:' + n.id, width: w, height: h };
        }),
        edges: calls.map(({ source, target }, i) => ({
          id: 'e:' + i, sources: ['n:' + source], targets: ['n:' + target],
        })),
      });
      const placed = new Map(graph.children?.map(n => [n.id, n]));
      for (const node of active) {
        const item = placed.get('n:' + node.id);
        if (item?.x == null || item.y == null) throw new Error('未能计算节点位置');
        node.position = { x: Math.round(item.x), y: Math.round(item.y) };
      }
      if (active.length > 12) wrapLayers(active, direction === 'DOWN', along, calls);
    }
    if (active.length) {
      const box = bounds(active);
      area = box;
      const { left, top } = box;
      for (const n of active) n.position = { x: n.position.x - left, y: n.position.y - top };
    }
    const resources = children.filter(n => !connected.has(n.id) && !entryRank.has(n.id) && isResource(n));
    const body = children.filter(n => !resources.includes(n));
    const others = body.filter(n => !connected.has(n.id) && !entryRank.has(n.id));
    const roles = ['primary', 'active_active', 'local_dr', 'remote_dr'];
    others.sort((a, b) => a.type.localeCompare(b.type) || roles.indexOf(a.data.role) - roles.indexOf(b.data.role));
    grid(others, active.length ? area.height + 88 : 0, area.width);
    // An isolated service can share an empty corner of the last tier. Never
    // squeeze a service into a corridor between callers and their targets.
    if (active.length && others.length && others.every(n => n.type === 'service')) {
      const idle = bounds(others);
      const x = area.width - idle.width, y = area.height - idle.height;
      if (x >= 0 && y >= 0 && active.every(n => {
        const { w, h } = resolveArchNodeSize(n);
        return n.position.x + w + siblingGap <= x || n.position.y + h + 80 <= y;
      })) {
        for (const n of others) n.position = { x: n.position.x + x, y: n.position.y + y - idle.top };
      }
    }
    for (const rank of [0.5, 1, 2]) {
      const row = body.filter(n => entryRank.get(n.id) === rank);
      if (row.length) pinEntryRow(row, body.filter(n => (entryRank.get(n.id) ?? 0) < rank), calls, owners);
    }
    placeResources(resources, body, owners, byId);
    const top = parent ? headerHeight(parent) : 32;
    for (const child of children) {
      child.position = { x: child.position.x + 24, y: child.position.y + top };
    }
    if (parent) {
      const size = bounds(children);
      const dc = parent.type === 'datacenter';
      parent.width = Math.max(dc ? 360 : 220, Math.ceil(size.width) + 48);
      parent.height = Math.max(dc ? 240 : 130, Math.ceil(size.height) + top + 24);
      parent.style = { ...parent.style, width: parent.width, height: parent.height };
    }
  }
  await layoutScope();
  return result;
}

function scorePlacement(nodes: ArchGraphNode[], { groups, links, entryRank, owners, regional }: ReturnType<typeof groupGraph>) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  let cost = 0;
  for (const [id, ids] of groups) {
    const siblings = ids.map(key => byId.get(key)!);
    const parent = byId.get(id);
    const boxes = siblings.map(n => ({ id: n.id, type: n.type, ...n.position, ...resolveArchNodeSize(n), rank: entryRank.get(n.id) ?? 0 }));
    for (let i = 0; i < boxes.length; i++) {
      const a = boxes[i];
      if (parent) {
        const { w, h } = resolveArchNodeSize(parent);
        if (a.x < 12 || a.y < headerHeight(parent) || a.x + a.w > w - 12 || a.y + a.h > h - 12) return Infinity;
      }
      for (let j = 0; j < i; j++) {
        const b = boxes[j];
        if (a.rank > b.rank && a.y + a.h >= b.y) return Infinity;
        if (b.rank > a.rank && b.y + b.h >= a.y) return Infinity;
        if (a.rank && a.rank === b.rank && a.y !== b.y) return Infinity;
        const gap = Math.max(b.x - a.x - a.w, a.x - b.x - b.w, b.y - a.y - a.h, a.y - b.y - b.h);
        if (gap < 0) return Infinity;
        if (gap < 32) cost += (32 - gap) / 4;
      }
    }
    // Prefer a consistent reading direction within each group. Lateral links
    // are cheaper than sending the reader back against the main flow.
    let down = 0, right = 0;
    const parents = new Map<string, ArchGraphNode[]>();
    const connected = new Set<string>();
    for (const { source, target } of links.get(id) || []) {
      connected.add(source);
      connected.add(target);
      const a = byId.get(source)!, b = byId.get(target)!;
      const upstream = parents.get(target) ?? [];
      upstream.push(a);
      parents.set(target, upstream);
      const from = resolveArchNodeSize(a), to = resolveArchNodeSize(b);
      const dx = b.position.x - a.position.x, dy = b.position.y - a.position.y;
      // A direct gateway edge is often a shortcut around a service call.
      // A shorter route shouldn't pull that dependency up beside its caller.
      const branch = b.type === 'service' && (a.type === 'service' || a.type === 'load_balancer');
      down += dy >= from.h ? 0 : (dy <= -to.h ? 12 : 4) + (branch ? 48 : 0);
      right += dx >= from.w ? 0 : dx <= -to.w ? 12 : 4;
    }
    // Parallel entrances read top to bottom. Avoid stacking independent
    // gateways on top of one another just to shorten their outgoing lines.
    const vertical = down <= right || boxes.some(b => b.rank || b.type === 'load_balancer');
    cost += vertical ? down : right;
    const services = boxes.filter(b => b.type === 'service' && connected.has(b.id));
    const gateways = siblings.filter(n => n.type === 'load_balancer' && connected.has(n.id) &&
      (parents.get(n.id) ?? []).every(p => entryRank.has(p.id)));
    if (gateways.length > 1) {
      const ys = gateways.map(n => n.position.y + resolveArchNodeSize(n).h / 2);
      cost += (Math.max(...ys) - Math.min(...ys)) / 3;
    }
    // Keep common callers contiguous, and private subtrees in disjoint columns.
    const region = regional.get(id);
    if (region) {
      const ordered = region.roots.map(key => byId.get(key)!).sort((a, b) => centerX(a) - centerX(b));
      cost += callerGaps(ordered, region.shared) * 16;
      // At a merge with both direct gateway calls and a continuing service
      // chain, keep at least one service-to-service path on the same axis.
      const continuing = new Set((links.get(id) ?? []).map(l => l.source));
      for (const child of services) {
        const callers = parents.get(child.id) ?? [];
        if (callers.length < 2 || !continuing.has(child.id)) continue;
        const chain = callers.filter(n => n.type === 'service');
        if (!chain.length || chain.length === callers.length) continue;
        const offset = Math.min(...chain.map(n => Math.abs(centerX(n) - child.x - child.w / 2)));
        cost += 48 * Math.min(1, offset / child.w);
      }
    }
    const roots = [...gateways, ...siblings.filter(n => entryRank.has(n.id))];
    let end = -Infinity;
    for (const root of roots.sort((a, b) => centerX(a) - centerX(b))) {
      const direct = services.filter(b => {
        const callers = parents.get(b.id);
        return callers?.length === 1 && callers[0] === root;
      });
      if (!direct.length) continue;
      const start = Math.min(...direct.map(b => b.x));
      cost += Math.max(0, end - start) / 4;
      end = Math.max(end, ...direct.map(b => b.x + b.w));
      if (direct.length > 1) {
        const center = direct.reduce((total, b) => total + b.x + b.w / 2, 0) / direct.length;
        cost += Math.abs(centerX(root) - center) / 32;
      }
    }
    const columns = serviceColumns(services.length);
    if (services.length > columns) {
      for (const box of services) {
        const y = box.y + box.h / 2;
        let count = 0;
        for (const b of services) if (b.y <= y && y < b.y + b.h) count++;
        cost += Math.max(0, count - columns) * 16;
      }
    }
    for (const node of siblings) {
      const refs = owners.get(node.id);
      const callers = refs ? [...refs].map(key => byId.get(key)!) : parents.get(node.id);
      if (!callers?.length) continue;
      if (refs && !entryRank.has(node.id) && callers.some(n => node.position.y < n.position.y + resolveArchNodeSize(n).h)) cost += 50;
      if (refs || vertical) {
        // Centre a shared dependency more strongly than an individual child.
        cost += Math.abs(centerX(node) - mean(callers)) / (callers.length > 1 || refs ? 90 : 420);
      }
    }
    const { width, height } = bounds(siblings);
    // Prefer a readable overview on a landscape canvas over a very long strip.
    cost += (Math.max(width, 1.45 * height) + 0.3 * (width + height)) / 100;
    if (siblings.length > 12) cost += Math.max(0, width / height - 2.8, height / width - 1.25) * siblings.length * 20;
  }
  return cost;
}

export async function optimizeLayout({ nodes, edges, edgesOnly, routingMode }: LayoutRequest): Promise<ArchGraphData> {
  // Worker results carry effective ports. A previous layoutRoute must not
  // override the new ports on replay/export. The editor merges the result
  // onto the authored edge and keeps the undo snapshot separately.
  const original = edges.map(edge => {
    if (!edge.layoutRoute) return edge;
    const { layoutRoute, ...resolved } = resolveLayoutEdge(edge);
    return resolved;
  });
  if (edgesOnly || nodes.length < 2) {
    const optimized = optimizeLayoutEdges(nodes, original, routingMode);
    return { nodes, edges: chooseRoutes(nodes, optimized, routingMode, original).edges };
  }

  // Candidate layouts share the topology, but each has its own geometry and port costs.
  const topology = groupGraph(nodes, edges);
  const elk = new ELK();
  function evaluate(placed: ArchGraphNode[], start: ArchGraphEdge[]) {
    const placement = scorePlacement(placed, topology);
    if (!Number.isFinite(placement)) return;
    const routes = optimizeLayoutEdges(placed, start, routingMode);
    return { placed, routes, placement, estimate: placement + routes.cost };
  }
  const current = evaluate(nodes, original);
  // Start fresh candidates from authored ports, not the last layout's choices.
  // Keep the resolved data so a previously cleared manual bend stays cleared.
  const seeds = edges.map((edge, i) => edge.layoutRoute
    ? { ...original[i], sourceHandle: edge.sourceHandle, targetHandle: edge.targetHandle } : edge);
  const placements: Placement[] = ['longest', 'nearest'];
  const regional = topology.regional.size > 0;
  if (regional) placements.push('regions', 'channels');
  if (!topology.entryRank.size && !nodes.some(n => n.type === 'load_balancer')) placements.push('RIGHT');
  if (nodes.length < 100 && edges.length < 80) placements.push('DOWN');
  const candidates = [];
  const seen = new Set<string>();
  for (const placement of placements) {
    const placed = await arrange(nodes, topology, elk, placement);
    // Cycles and very wide ranks can send several strategies to the same ELK
    // fallback. Never spend multiple finalist slots on identical geometry.
    const key = JSON.stringify(placed.map(n => [n.position.x, n.position.y, n.width, n.height]));
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = evaluate(placed, seeds);
    if (candidate) candidates.push(candidate);
    if (!topology.links.size) break;
  }
  // Recheck the leading candidates after A*, lane separation and bundling.
  // Always compare the original geometry to preserve well arranged drafts.
  const finalists = candidates.sort((a, b) => a.estimate - b.estimate).slice(0, regional ? 3 : 2);
  if (current) finalists.unshift(current);
  let bestCost = Infinity;
  let best = { nodes, edges: original };
  for (const { placed, routes, placement } of finalists) {
    const movement = placed.reduce((sum, n, i) => sum + Math.min(1,
      Math.hypot(n.position.x - nodes[i].position.x, n.position.y - nodes[i].position.y) / 600), 0);
    const route = chooseRoutes(placed, routes, routingMode, placed === nodes ? original : undefined);
    // A small port improvement alone shouldn't rearrange an entire branch
    // on a second run. Moving six nodes a full span costs one line crossing.
    const cost = placement + movement + route.cost;
    if (cost + 0.01 < bestCost) {
      bestCost = cost;
      best = { nodes: placed, edges: route.edges };
    }
  }
  if (regional && best.nodes !== nodes) best.edges = refineLongRoutes(best.nodes, best.edges, routingMode);
  return best;
}

function chooseRoutes(
  nodes: ArchGraphNode[], optimized: ReturnType<typeof optimizeLayoutEdges>, mode: ArchRoutingMode, current?: ArchGraphEdge[],
) {
  const boxes = resolveNodeBoxMap(nodes);
  const variants = current ? [current] : [];
  for (const candidate of [optimized.edges, optimized.alignedPorts, alignBundlePorts(boxes, optimized.edges, mode)]) {
    if (!variants.some(prev => candidate.every((e, i) => prev[i] === e))) variants.push(candidate);
  }
  let best = { cost: Infinity, edges: optimized.edges };
  for (const edges of variants) {
    const cost = scoreLayoutEdges(boxes, edges, mode, true);
    if (cost + 0.01 < best.cost) best = { cost, edges };
  }
  return best;
}
