import { describe, expect, it } from 'vitest';
import type { ArchGraphNode } from '@/api/types';
import { optimizeLayout } from './archLayout';
import { resolveAbsolutePos, resolveArchNodeSize, resolveLayoutEdge, resolveNodeBoxMap } from './archMeta';
import { routeGraphEdges } from './archRouting';

function node(id: string, x = 0, y = 0, type: ArchGraphNode['type'] = 'service', parentId?: string): ArchGraphNode {
  return { id, parentId, type, position: { x, y }, measured: { width: 164, height: 80 }, data: {} };
}

function edge(source: string, target: string, sourceHandle = 'bottom', targetHandle = 'top') {
  return { id: source + '-' + target, source, target, sourceHandle, targetHandle };
}

function checkGeometry(nodes: ArchGraphNode[]) {
  for (const n of nodes) {
    const { w, h } = resolveArchNodeSize(n);
    const { x, y } = n.position;
    const parent = nodes.find(p => p.id === n.parentId);
    if (parent) {
      const size = resolveArchNodeSize(parent);
      expect(x).toBeGreaterThanOrEqual(12);
      expect(y).toBeGreaterThanOrEqual(parent.type === 'datacenter' ? 60 : 48);
      expect(x + w).toBeLessThanOrEqual(size.w);
      expect(y + h).toBeLessThanOrEqual(size.h);
    }
    for (const other of nodes) {
      if (n.parentId !== other.parentId || n === other) continue;
      const b = resolveArchNodeSize(other);
      const gap = Math.max(other.position.x - x - w, x - other.position.x - b.w,
        other.position.y - y - h, y - other.position.y - b.h);
      expect(gap).toBeGreaterThanOrEqual(0);
    }
  }
}

function checkEntries(nodes: ArchGraphNode[]) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const top = (n: ArchGraphNode) => resolveAbsolutePos(n, byId).y;
  const domains = nodes.filter(n => n.type === 'domain');
  const body = nodes.filter(n => n.type !== 'domain' && !domains.some(entry => entry.parentId === n.id));
  expect(Math.max(...domains.map(n => top(n) + resolveArchNodeSize(n).h))).toBeLessThan(Math.min(...body.map(top)));
}

describe('architecture layout', () => {
  it.each(['orthogonal', 'bezier'] as const)('groups staggered callers arriving on different faces of one target in %s', async routingMode => {
    const nodes = [node('a', 0, 0), node('b', 234, 55), node('c', 468, 110), node('hub', 234, 420)];
    const edges = [edge('a', 'hub', 'right', 'right'), edge('b', 'hub', 'top', 'left'), edge('c', 'hub', 'bottom', 'bottom')]
      .map(e => ({ ...e, data: { protocol: 'HTTPS', port: '443' } }));
    const original = structuredClone({ nodes, edges });
    for (const edgesOnly of [true, false]) {
      const config = { routingMode, edgesOnly };
      const result = await optimizeLayout({ ...config, nodes, edges });
      const paths = routeGraphEdges(result.edges, resolveNodeBoxMap(result.nodes), routingMode);
      const ids = edges.map(e => e.id);
      expect(new Set(result.edges.map(e => e.targetHandle ?? 'top')).size).toBe(1);
      for (const e of result.edges) expect(paths.get(e.id)?.bundle?.ids).toEqual(ids);
      expect(result.edges.map(e => [e.id, e.source, e.target, e.data])).toEqual(edges.map(e => [e.id, e.source, e.target, e.data]));
      if (edgesOnly) expect(result.nodes).toEqual(nodes);
      expect(await optimizeLayout({ ...config, ...result })).toEqual(result);
    }
    expect({ nodes, edges }).toEqual(original);
  });

  it('moves callers to a common side of a surrounded target before joining their routes', async () => {
    const nodes = [node('entry', 0, 0, 'domain'), node('left', 0, 400), node('right', 850, 400),
      node('bottom', 420, 640), node('hub', 420, 400)];
    const edges = [edge('entry', 'left'), edge('entry', 'right'), edge('entry', 'bottom'),
      edge('left', 'hub', 'right', 'left'), edge('right', 'hub', 'left', 'right'), edge('bottom', 'hub', 'top', 'bottom')];
    const config = { routingMode: 'orthogonal', edgesOnly: false } as const;
    const result = await optimizeLayout({ ...config, nodes, edges });
    const boxes = resolveNodeBoxMap(result.nodes);
    const routes = routeGraphEdges(result.edges, boxes, config.routingMode);
    checkGeometry(result.nodes);
    checkEntries(result.nodes);
    for (const id of ['left', 'right', 'bottom']) {
      const caller = boxes.get(id)!;
      expect(caller.y + caller.h).toBeLessThan(boxes.get('hub')!.y);
      expect(routes.get('entry-' + id)?.bundle?.ids).toEqual(['entry-bottom', 'entry-left', 'entry-right']);
      expect(routes.get(id + '-hub')?.bundle?.ids).toEqual(['bottom-hub', 'left-hub', 'right-hub']);
    }
    expect(await optimizeLayout({ ...config, ...result })).toEqual(result);
  });

  it('leaves gaps between staggered callers for the shared approach', async () => {
    const sources = Array.from({ length: 12 }, (_, i) => node('caller-' + i, i * 234, (i % 3) * 55));
    const nodes = [...sources, node('hub', 1287, 420)];
    const sides = ['left', 'top', 'right', 'bottom'];
    const edges = sources.map((n, i) => edge(n.id, 'hub', sides[(i + 1) % 4], sides[i % 4]));
    const config = { routingMode: 'orthogonal', edgesOnly: false } as const;
    const result = await optimizeLayout({ ...config, nodes, edges });
    checkGeometry(result.nodes);
    const rows = result.nodes.slice(0, -1);
    expect(new Set(rows.map(n => n.position.y)).size).toBe(2);
    expect(new Set(rows.map(n => n.position.x)).size).toBe(sources.length);
    const paths = routeGraphEdges(result.edges, resolveNodeBoxMap(result.nodes), config.routingMode);
    for (const edge of edges) expect(paths.get(edge.id)?.bundle?.ids).toHaveLength(sources.length);
    expect(await optimizeLayout({ ...config, ...result })).toEqual(result);
  });

  it('orders a gateway with two entry points, shared dependencies and return paths', async () => {
    const nodes = [
      node('entry', 750, 100, 'domain'),
      { ...node('ext', 0, 200, 'external_layer'), width: 240, height: 150 },
      node('client', 30, 54, 'external', 'ext'), node('g', 750, 310), node('a', 350, 290),
      node('display', 450, 100), node('game', 1050, 100), node('activity', 1150, 370),
      node('qual', 410, 500), node('user', 640, 500), node('assets', 950, 500),
      node('reward', 250, 810), node('msg', 1060, 780),
    ];
    const edges = [
      edge('entry', 'g'), edge('ext', 'a', 'right', 'left'), edge('g', 'display', 'top', 'right'),
      edge('g', 'game', 'top', 'left'), edge('g', 'qual', 'left'), edge('g', 'user'),
      edge('g', 'assets'), edge('g', 'activity', 'right', 'left'), edge('a', 'qual'),
      edge('a', 'user', 'right', 'left'), edge('qual', 'reward'), edge('qual', 'msg', 'right', 'left'),
      edge('activity', 'msg'), edge('reward', 'user', 'top', 'bottom'), edge('reward', 'assets', 'top', 'bottom'),
    ];
    const config = { routingMode: 'orthogonal', edgesOnly: false } as const;
    const original = structuredClone({ nodes, edges });
    const result = await optimizeLayout({ nodes, edges, ...config });
    expect({ nodes, edges }).toEqual(original);
    checkGeometry(result.nodes);
    checkEntries(result.nodes);
    expect(result.nodes.map(n => n.position)).not.toEqual(nodes.map(n => n.position));
    expect(result.edges.map(e => [e.id, e.source, e.target])).toEqual(edges.map(e => [e.id, e.source, e.target]));
    expect(await optimizeLayout({ ...result, ...config })).toEqual(result);
    const routed = await optimizeLayout({ nodes, edges, ...config, edgesOnly: true });
    expect(routed.nodes).toEqual(nodes);
    expect(routed.edges).not.toEqual(edges);
  });

  it.each(['orthogonal', 'bezier'] as const)('pins connected, cyclic and isolated domains to one top row in %s mode', async routingMode => {
    const nodes = [
      node('left'), node('right', 350), node('a', 0, 200, 'domain'), node('b', 350, 200, 'domain'),
      node('idle', 580, 0, 'domain'),
    ];
    const edges = [edge('left', 'a'), edge('a', 'left'), edge('b', 'right')];
    const graph = { nodes, edges, routingMode, edgesOnly: false };
    const result = await optimizeLayout(graph);
    checkGeometry(result.nodes);
    checkEntries(result.nodes);
    expect(new Set(result.nodes.slice(2).map(n => n.position.y)).size).toBe(1);
    expect((await optimizeLayout({ ...graph, ...result })).nodes).toEqual(result.nodes);
    expect((await optimizeLayout({ ...graph, edgesOnly: true })).nodes).toEqual(nodes);
  });

  it('prioritizes entries over a compact original grid and keeps nested domains in their data centre', async () => {
    const nodes = [
      node('api'), node('dc', 300, 200, 'datacenter'), node('inner', 0, 160, 'domain', 'dc'),
      node('child', 0, 60, 'service', 'dc'), node('outer', 300, 0, 'domain'),
    ];
    const result = await optimizeLayout({ nodes, edges: [], routingMode: 'orthogonal', edgesOnly: false });
    checkGeometry(result.nodes);
    checkEntries(result.nodes);
    expect(result.nodes[2].parentId).toBe('dc');
    expect(result.nodes[4].position.y).toBeLessThan(result.nodes[1].position.y);
    const compact = [node('service'), node('domain', 185, 0, 'domain')];
    const placed = await optimizeLayout({ nodes: compact, edges: [], routingMode: 'orthogonal', edgesOnly: false });
    checkEntries(placed.nodes);
    expect(placed.nodes[1].position.x).toBe(placed.nodes[0].position.x);
  });

  it('aligns the entry above its target without reviving a cleared bend on subsequent runs', async () => {
    const nodes = [node('api'), node('domain', 300, 0, 'domain')];
    const link = {
      ...edge('domain', 'api', 'left', 'right'), data: { bendOffset: 25 },
      layoutRoute: { sourceHandle: 'right', targetHandle: 'left', resetBend: true },
    };
    const config = { routingMode: 'orthogonal', edgesOnly: false } as const;
    const placed = await optimizeLayout({ nodes, edges: [link], ...config });
    checkEntries(placed.nodes);
    expect(placed.nodes[0].position.x).toBe(placed.nodes[1].position.x);
    expect(placed.edges[0].data?.bendOffset).toBeUndefined();
    expect(resolveLayoutEdge(placed.edges[0])).toEqual(placed.edges[0]);
    const saved = { ...link, layoutRoute: { sourceHandle: 'bottom', targetHandle: 'top', resetBend: true } };
    const again = await optimizeLayout({ nodes: placed.nodes, edges: [saved], ...config });
    expect(again.nodes).toEqual(placed.nodes);
    expect(again.edges[0].data?.bendOffset).toBeUndefined();
    expect(link).toMatchObject({ sourceHandle: 'left', targetHandle: 'right', data: { bendOffset: 25 } });
  });

  it('sizes nested layers from measured resources and keeps associations separate from actual edges', async () => {
    const nodes = [
      node('dc', 0, 0, 'datacenter'), node('dr', 0, 0, 'datacenter'),
      { ...node('api', 0, 0, 'service', 'dc'), data: { linked_middleware_node_ids: ['db'] } },
      { ...node('layer', 0, 0, 'middleware_layer', 'dc'), data: { description: '数据层' } },
      { ...node('db', 0, 0, 'middleware', 'layer'), measured: { width: 322, height: 125 } },
      node('cache', 0, 0, 'middleware', 'layer'), node('replica', 0, 0, 'middleware', 'dr'),
      node('orphan'), node('entry', 0, 0, 'domain'),
    ];
    const edges = [edge('entry', 'api'), { ...edge('db', 'replica'), data: { crossCenterKind: 'replication' as const } }];
    const placed = await optimizeLayout({ nodes, edges, routingMode: 'orthogonal', edgesOnly: false });
    checkGeometry(placed.nodes);
    checkEntries(placed.nodes);
    expect(placed.nodes.map(n => [n.id, n.parentId, n.data])).toEqual(nodes.map(n => [n.id, n.parentId, n.data]));
    expect(placed.edges.map(e => e.id)).toEqual(edges.map(e => e.id));
    expect(placed.nodes[3].width).toBeGreaterThan(322);
    expect(placed.nodes[4].position.y).toBeGreaterThan(60);
  });

  it('keeps a tidy layout and handles cycles and isolated nodes', async () => {
    const config = { routingMode: 'bezier', edgesOnly: false } as const;
    const simple = { nodes: [node('a'), node('b', 0, 150)], edges: [edge('a', 'b')] };
    expect(await optimizeLayout({ ...config, ...simple })).toEqual(simple);
    const result = await optimizeLayout({
      ...config, nodes: [node('a'), node('b'), node('c'), node('d')],
      edges: [edge('a', 'b'), edge('b', 'c'), edge('c', 'a')],
    });
    checkGeometry(result.nodes);
  });

  it('aligns gateway branches, shared services and resources without laying out implicit links as calls', async () => {
    const nodes = ['left', 'right', 'a', 'b', 'a1', 'b1', 'a2', 'b2', 'shared']
      .map((id, i) => node(id, 0, 0, i < 2 ? 'domain' : 'service'));
    const edges = [edge('left', 'a'), edge('right', 'b'), edge('a', 'a1'), edge('b', 'b1'),
      edge('a', 'a2'), edge('b', 'b2'), edge('a2', 'shared'), edge('b1', 'shared')];
    const config = { routingMode: 'orthogonal', edgesOnly: false, edges } as const;
    const before = await optimizeLayout({ ...config, nodes });
    nodes[4].data.linked_middleware_node_ids = ['db1', 'cache'];
    nodes[5].data.linked_middleware_node_ids = ['db2', 'cache'];
    const withRefs = [...nodes, node('db1', 0, 0, 'storage'), node('db2', 0, 0, 'storage'),
      node('cache', 0, 0, 'middleware'), node('idle', 0, 0, 'middleware')];
    const result = await optimizeLayout({ ...config, nodes: withRefs });
    checkGeometry(result.nodes);
    expect(result.edges.map(e => e.id)).toEqual(edges.map(e => e.id));
    expect(result.nodes.slice(0, nodes.length).map(n => n.position)).toEqual(before.nodes.map(n => n.position));
    const pos = Object.fromEntries(result.nodes.map(n => [n.id, n.position]));
    expect(pos.a.x).toBeCloseTo((pos.a1.x + pos.a2.x) / 2);
    expect(pos.shared.x).toBeCloseTo((pos.a2.x + pos.b1.x) / 2);
    expect(pos.db1.x).toBe(pos.a1.x);
    expect(pos.db2.x).toBe(pos.b1.x);
    expect(pos.cache.x).toBeCloseTo((pos.a1.x + pos.b1.x) / 2);
    expect(pos.cache.y).toBeGreaterThan(pos.shared.y);
    expect(pos.idle.y).toBeGreaterThan(pos.cache.y);
    const up = { ...node('source', 0, 0, 'external'), data: { direction: 'upstream' } };
    nodes[3].data.linked_external_node_ids = [up.id];
    const linked = await optimizeLayout({ ...config, nodes: [...withRefs, up] });
    checkEntries(linked.nodes);
    expect(linked.nodes.at(-1)!.position.y).toBeLessThan(linked.nodes[3].position.y);
  });

  it('reserves more space for independent protocol lanes than a single shared trunk', async () => {
    const services = Array.from({ length: 8 }, (_, i) => node('s' + i));
    const nodes = [node('d', 0, 0, 'domain'), node('g'), ...services];
    const run = (separate: boolean) => optimizeLayout({
      nodes, routingMode: 'orthogonal', edgesOnly: false,
      edges: [edge('d', 'g'), ...services.map((s, i) => ({ ...edge('g', s.id), data: { port: separate ? String(8000 + i) : '80' } }))],
    });
    const grouped = await run(false), independent = await run(true);
    const gap = (graph: typeof grouped) => graph.nodes[2].position.y - graph.nodes[1].position.y;
    expect(gap(independent)).toBeGreaterThan(gap(grouped));
    const span = (graph: typeof grouped) => Math.max(...graph.nodes.map(n => n.position.x));
    expect(span(independent)).toBeGreaterThan(span(grouped));
  });

  it('wraps both wide resource shelves and the children of a large layer without changing ownership', async () => {
    const layers = Array.from({ length: 8 }, (_, i) => node('layer' + i, 0, 0, 'middleware_layer'));
    const children = Array.from({ length: 16 }, (_, i) => node('m' + i, 0, 0, 'middleware', 'layer0'));
    const service = { ...node('service'), data: { linked_middleware_node_ids: layers.map(l => l.id) } };
    const config = { routingMode: 'orthogonal', edgesOnly: false } as const;
    const result = await optimizeLayout({
      ...config, nodes: [node('entry', 0, 0, 'domain'), service, ...layers, ...children], edges: [edge('entry', 'service')],
    });
    checkGeometry(result.nodes);
    const rows = (list: ArchGraphNode[]) => new Set(list.map(n => n.position.y)).size;
    expect(rows(result.nodes.filter(n => n.type === 'middleware_layer'))).toBeGreaterThan(1);
    const items = result.nodes.filter(n => n.parentId === 'layer0');
    expect(items).toHaveLength(children.length);
    expect(rows(items)).toBeGreaterThan(1);
    expect(await optimizeLayout({ ...config, ...result })).toEqual(result);
  });

  it.each([
    ['orthogonal', true, 6], ['bezier', true, 6], ['orthogonal', true, 9], ['orthogonal', false, 4],
  ] as const)('separates a flat service row (%s, gateway=%s, %i per branch)', async (routingMode, gateway, count) => {
    const nodes = [
      node('east', 550, 0, 'domain'), node('west', 1870, 0, 'domain'),
    ];
    const roots = gateway ? ['a', 'b'] : ['east', 'west'];
    if (gateway) nodes.push(node('a', 550, 180, 'load_balancer'), node('b', 1870, 180, 'load_balancer'));
    const edges = gateway ? [edge('east', 'a'), edge('west', 'b')] : [];
    for (let i = 0; i < count; i++) {
      for (const [j, id] of roots.entries()) {
        nodes.push(node(id + i, (i + j * count) * 220, 360));
        edges.push(edge(id, id + i));
      }
    }
    const config = { routingMode, edgesOnly: false };
    const result = await optimizeLayout({ ...config, nodes, edges });
    checkGeometry(result.nodes);
    checkEntries(result.nodes);
    const pos = new Map(result.nodes.map(n => [n.id, n.position]));
    const branch = (id: string) => nodes.filter(n => n.type === 'service' && n.id.startsWith(id)).map(n => pos.get(n.id)!);
    for (const id of roots) {
      const children = branch(id);
      expect(new Set(children.map(n => n.y)).size).toBeGreaterThan(1);
      expect(children.every(n => n.y > pos.get(id)!.y)).toBe(true);
      expect(pos.get(id)!.x).toBeCloseTo(children.reduce((x, child) => x + child.x, 0) / children.length);
    }
    expect(Math.max(...branch(roots[0]).map(n => n.x))).toBeLessThan(Math.min(...branch(roots[1]).map(n => n.x)));
    expect(await optimizeLayout({ ...config, ...result })).toEqual(result);
  });

  it('keeps a mixed-height, multi-entrance diagram readable and deterministic after final routing', async () => {
    const nodes: ArchGraphNode[] = [];
    const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + (i + 1));
    for (const [prefix, count, type, height] of [
      ['D', 4, 'domain', 71], ['G', 7, 'load_balancer', 69], ['S', 19, 'service', 81],
    ] as const) {
      for (const id of ids(prefix, count)) nodes.push({ ...node(id, 0, 0, type), measured: { width: 164, height } });
    }
    for (const [prefix, counts] of [['X', [1, 3, 1, 1, 1]], ['R', [1, 5, 4, 1, 1, 1, 3, 5, 1]]] as const) {
      counts.forEach((count, i) => {
        const id = prefix + (i + 1);
        nodes.push(node(id, 0, 0, prefix === 'R' ? 'middleware_layer' : 'external_layer'));
        for (const key of ids(id + '.', count)) {
          const item = node(key, 0, 0, prefix === 'R' ? 'middleware' : 'external', id);
          if (['X1', 'X2', 'X5'].includes(id)) item.data.direction = 'upstream';
          nodes.push(item);
        }
      });
    }
    nodes.filter(n => n.type === 'service').forEach((s, i) => { s.data.linked_middleware_node_ids = ['R' + (i % 9 + 1)]; });
    const calls: Record<string, string> = {
      D1: 'G1', X1: 'G2', D2: 'G3', X2: 'G4', D3: 'G5', D4: 'G6', X5: 'G7',
      G1: 'S1 S2 S4 S5', G2: 'S1 S3', G3: 'S1 S2 S3 S4 S5 S6 S7', G4: 'S1 S2 S5 S8', G5: 'S9',
      G6: 'S12 S13 S14 S15 S16', G7: 'S18', S1: 'S2 S3 R4', S2: 'S3 S4', S5: 'R4', S7: 'S1 S2',
      S8: 'S2 R4 X3', S9: 'R4 X3', X3: 'S11', R4: 'S10 S11 X4', S13: 'R4 S14', S18: 'S19',
    };
    const edges = Object.entries(calls).flatMap(([from, tos]) => tos.split(' ').map(to => edge(from, to)));
    const config = { routingMode: 'orthogonal', edgesOnly: false } as const;
    const result = await optimizeLayout({ nodes, edges, ...config });
    checkGeometry(result.nodes);
    checkEntries(result.nodes);
    const boxes = resolveNodeBoxMap(result.nodes);
    // A gateway shortcut must not flatten the call chain onto its first tier.
    for (const [from, to] of [['S7', 'S1'], ['S1', 'S2'], ['S2', 'S3'], ['S2', 'S4'], ['S13', 'S14'], ['S18', 'S19']]) {
      const a = boxes.get(from)!, b = boxes.get(to)!;
      expect(b.y).toBeGreaterThan(a.y + a.h);
    }
    const services = ids('S', 19).map(id => boxes.get(id)!);
    // Gateway shortcuts may skip tiers. Their callers should still form one
    // interval, leaving the independent fan and the chain to its right clear.
    const order = ids('G', 7).sort((a, b) => boxes.get(a)!.x - boxes.get(b)!.x);
    for (const id of ids('S', 5)) {
      const callers = order.flatMap((key, i) => calls[key].split(' ').includes(id) ? [i] : []);
      expect(callers.at(-1)! - callers[0] + 1).toBe(callers.length);
    }
    const center = (id: string) => boxes.get(id)!.x + boxes.get(id)!.w / 2;
    expect(center('S7')).toBe(center('S1'));
    expect(center('S1')).toBe(center('S2'));
    expect(center('G7')).toBe(center('S18'));
    expect(center('S18')).toBe(center('S19'));
    expect(Math.max(...ids('S', 8).map(center))).toBeLessThan(Math.min(...['S12', 'S13', 'S14', 'S15', 'S16'].map(center)));
    for (const box of services) {
      const mid = box.y + box.h / 2;
      expect(services.filter(b => b.y <= mid && b.y + b.h >= mid).length).toBeLessThanOrEqual(8);
    }
    const width = Math.max(...Array.from(boxes.values(), b => b.x + b.w));
    const height = Math.max(...Array.from(boxes.values(), b => b.y + b.h));
    expect(width / height).toBeGreaterThan(1);
    expect(width / height).toBeLessThan(2.8);
    // The unconnected service fits beside the downstream row and should not
    // push all middleware down by a whole extra tier.
    const idle = boxes.get('S17')!, tail = boxes.get('S11')!;
    expect(idle.y).toBeLessThan(tail.y + tail.h);
    const shelves = ids('R', 9).filter(id => id !== 'R4').map(id => boxes.get(id)!);
    const rows = new Set(shelves.map(n => n.y));
    expect(rows.size).toBe(2);
    expect(new Set(shelves.map(n => n.x + n.w / 2)).size).toBe(4);
    for (const y of rows) {
      const row = shelves.filter(n => n.y === y);
      expect(row).toHaveLength(4);
      expect(row.some(n => n.x < width / 2)).toBe(true);
      expect(row.some(n => n.x + n.w > width / 2)).toBe(true);
    }
    const paths = routeGraphEdges(result.edges, boxes, 'orthogonal');
    expect(new Set([...paths.values()].flatMap(p => p.bundle ? [p.bundle] : [])).size).toBeGreaterThan(3);
    // Count each physical intersection once, excluding branch junctions.
    const segments = [...paths.values()].flatMap(({ points, bundle }) =>
      points?.slice(1).map((b, i) => ({ a: points[i], b, bundle })) ?? []);
    const crossings = new Set<string>();
    const between = (x: number, a: number, b: number) => Math.min(a, b) < x && x < Math.max(a, b);
    for (const h of segments.filter(s => s.a.y === s.b.y)) {
      for (const v of segments.filter(s => s.a.x === s.b.x)) {
        if (h.bundle && h.bundle === v.bundle) continue;
        if (between(v.a.x, h.a.x, h.b.x) && between(h.a.y, v.a.y, v.b.y)) crossings.add(v.a.x + ',' + h.a.y);
      }
    }
    expect(paths.size).toBe(edges.length);
    expect(crossings.size).toBeLessThan(40); // 68 on the previous layout
    expect(await optimizeLayout({ ...config, ...result })).toEqual(result);
  });

  it('keeps equal-depth shared branches stable when edge order changes', async () => {
    const nodes = [...'ABCDEFGHI'].map((id, i) => node(id, 0, 0, i < 3 ? 'load_balancer' : 'service'));
    const edges = 'AD AE BD CF DG EH FI AF BE DF DH EF EG'.split(' ').map(([a, b]) => edge(a, b));
    const config = { nodes, routingMode: 'orthogonal', edgesOnly: false } as const;
    const result = await optimizeLayout({ ...config, edges });
    const reversed = await optimizeLayout({ ...config, edges: edges.slice().reverse() });
    checkGeometry(result.nodes);
    expect(reversed.nodes).toEqual(result.nodes);
    expect(reversed.edges.slice().reverse()).toEqual(result.edges);
  });

  it('wraps a large gateway fan-out into a readable area instead of a single long strip', async () => {
    const services = Array.from({ length: 99 }, (_, i) => node('s' + i));
    const placed = await optimizeLayout({
      nodes: [node('gateway'), ...services], edges: services.map(n => edge('gateway', n.id)),
      routingMode: 'orthogonal', edgesOnly: false,
    });
    checkGeometry(placed.nodes);
    expect(Math.max(...placed.nodes.map(n => n.position.x))).toBeLessThan(5000);
    expect(Math.max(...placed.nodes.map(n => n.position.y))).toBeLessThan(4000);
  });
});
