import { describe, expect, it } from 'vitest';
import type { ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { resolveNodeBoxMap } from './archMeta';
import { optimizeLayout } from './archLayout';
import { routeGraphEdges } from './archRouting';
import { alignBundlePorts, optimizeLayoutEdges, scoreLayoutEdges } from './archLayoutRouting';

function node(id: string, x: number, y: number): ArchGraphNode {
  return { id, type: 'service', position: { x, y }, width: 160, height: 80, data: {} };
}

function edge(source: string, target: string, sourceHandle = 'bottom', targetHandle = 'top'): ArchGraphEdge {
  return { id: source + '-' + target, source, target, sourceHandle, targetHandle };
}

describe('layout port selection', () => {
  it.each(['orthogonal', 'bezier'] as const)('uses absolute geometry without changing business data in %s mode', (mode) => {
    const nodes: ArchGraphNode[] = [
      { ...node('dc', 500, 100), type: 'datacenter', width: 500, height: 320 },
      { ...node('layer', 40, 50), type: 'middleware_layer', parentId: 'dc', width: 300, height: 160 },
      { ...node('a', 20, 40), type: 'middleware', parentId: 'layer' },
      node('b', 100, 190),
    ];
    const data = { order: 4, direction: 'bidirectional', protocol: 'TCP', linkScope: 'cross_center' as const };
    const original = [{ ...edge('a', 'b'), label: 'replication', data: Object.freeze({ ...data, bendOffset: 180 }) }];
    const next = optimizeLayoutEdges(nodes, original, mode).edges;
    expect(next).toEqual([{ ...original[0], sourceHandle: 'left', targetHandle: 'right', data }]);
    expect(original[0].data.bendOffset).toBe(180);
    expect(scoreLayoutEdges(resolveNodeBoxMap(nodes), next, mode)).toBeCloseTo(3);
    expect(optimizeLayoutEdges(nodes, next, mode).edges).toEqual(next);
  });

  it('keeps unobstructed manual bends and default handles, clears a bend that turns through its own node', () => {
    const nodes = [node('a', 0, 0), node('b', 50, 320)];
    const good = [{ id: 'ab', source: 'a', target: 'b', data: { bendOffset: 18, order: 1 } }];
    expect(optimizeLayoutEdges(nodes, good, 'orthogonal').edges).toBe(good);
    const bad = [{ ...good[0], data: { bendOffset: -200, order: 1 } }];
    expect(optimizeLayoutEdges(nodes, bad, 'orthogonal').edges).toEqual([{ ...good[0], data: { order: 1 } }]);
  });

  it('bypasses a blocker using an open side and ignores datacenter backdrops', () => {
    const nodes = [node('a', 0, 0), node('m', 300, 0), node('b', 600, 0), node('upper', 300, -110)];
    const edges = [edge('a', 'b', 'right', 'left')];
    expect(optimizeLayoutEdges(nodes, edges, 'orthogonal').edges).toEqual([edge('a', 'b', 'bottom', 'bottom')]);
    expect(optimizeLayoutEdges([nodes[0], { ...nodes[1], type: 'datacenter' }, nodes[2]], edges, 'orthogonal').edges).toBe(edges);
  });

  it('chooses the other elbow to avoid a crossing with a shorter route, independently of edge order', () => {
    const nodes = [node('a', 0, 0), node('b', 600, 400), node('c', -250, 175), node('d', 160, 175)];
    const edges = [edge('a', 'b', 'bottom', 'left'), edge('c', 'd', 'right', 'left')];
    const next = optimizeLayoutEdges(nodes, edges, 'orthogonal').edges;
    expect(next).toEqual([edge('a', 'b', 'right', 'top'), edges[1]]);
    expect(scoreLayoutEdges(resolveNodeBoxMap(nodes), edges, 'orthogonal') - scoreLayoutEdges(resolveNodeBoxMap(nodes), next, 'orthogonal')).toBeCloseTo(6);
    expect(optimizeLayoutEdges(nodes, [...edges].reverse(), 'orthogonal').edges).toEqual([...next].reverse());
  });

  it('penalizes long overlapping trunks and respects automatic corridor separation', () => {
    const nodes = [node('a', 0, 0), node('b', 600, 400), node('c', 200, 0), node('d', 800, 400)];
    const edges = [edge('a', 'b'), edge('c', 'd')];
    const overlap = edges.map((e) => ({ ...e, data: { bendOffset: 40 } }));
    expect(scoreLayoutEdges(resolveNodeBoxMap(nodes), overlap, 'orthogonal')).toBeGreaterThan(scoreLayoutEdges(resolveNodeBoxMap(nodes), edges, 'orthogonal') + 10);
  });

  it('preserves missing endpoints and self loops without inventing a route', () => {
    const nodes = [node('a', 0, 0)];
    const edges = [edge('a', 'missing'), edge('a', 'a')];
    expect(optimizeLayoutEdges(nodes, edges, 'orthogonal').edges).toBe(edges);
    expect(scoreLayoutEdges(resolveNodeBoxMap(nodes), edges, 'orthogonal')).toBe(0);
  });

  it('penalizes two labels that overlap on otherwise separate paths', () => {
    const nodes = [node('a', 0, 0), node('b', 500, 0), node('c', 0, 18), node('d', 500, 18)];
    const edges = [edge('a', 'b', 'right', 'left'), edge('c', 'd', 'right', 'left')];
    const labeled = edges.map(e => ({ ...e, label: 'HTTPS' }));
    expect(scoreLayoutEdges(resolveNodeBoxMap(nodes), labeled, 'orthogonal')).toBeGreaterThan(scoreLayoutEdges(resolveNodeBoxMap(nodes), edges, 'orthogonal'));
  });

  it('distinguishes a cluster of crossings from equally many distributed crossings', () => {
    const score = (gap: number) => {
      const nodes: ArchGraphNode[] = [], edges: ArchGraphEdge[] = [];
      for (let i = 0; i < 4; i++) {
        const x = i * gap;
        const point = (id: string, dx: number, y: number) => ({ ...node(id + i, x + dx, y), width: 10, height: 10 });
        nodes.push(point('a', -36, 0), point('b', 36, 0), point('c', 0, -36), point('d', 0, 36));
        edges.push(edge('a' + i, 'b' + i, 'right', 'left'), edge('c' + i, 'd' + i));
      }
      return scoreLayoutEdges(resolveNodeBoxMap(nodes), edges, 'orthogonal', true);
    };
    expect(score(94)).toBeGreaterThan(score(400));
  });

  it('scores the actual obstacle bypass and counts shared trunk segments only once', () => {
    const blockers = resolveNodeBoxMap([node('a', 0, 0), node('wall', 310, 0), node('b', 660, 0)]);
    const blocked = [edge('a', 'b', 'right', 'left')];
    const direct = scoreLayoutEdges(blockers, blocked, 'orthogonal');
    expect(routeGraphEdges(blocked, blockers, 'orthogonal').get('a-b')?.avoided).toBe(true);
    expect(scoreLayoutEdges(blockers, blocked, 'orthogonal', true)).toBeLessThan(direct);

    const row = Array.from({ length: 5 }, (_, i) => node('s' + i, (i - 2) * 232, 310));
    const boxes = resolveNodeBoxMap([node('hub', 0, 0), ...row]);
    const links = row.map(n => edge('hub', n.id));
    const paths = routeGraphEdges(links, boxes, 'orthogonal');
    expect(paths.get(links[0].id)?.bundle?.ids).toHaveLength(5);
    const separate = links.reduce((total, link) => total + scoreLayoutEdges(boxes, [link], 'orthogonal', true), 0);
    expect(scoreLayoutEdges(boxes, links, 'orthogonal', true)).toBeLessThan(separate);
  });

  it('uses a shared approach for a row of callers when the side ports would become crowded', () => {
    const callers = Array.from({ length: 11 }, (_, i) => node(String(i), (i - 5) * 232, 0));
    const nodes = [...callers, node('gateway', 0, 224)];
    const edges = callers.map((n) => edge(n.id, 'gateway', 'top', 'bottom'));
    expect(optimizeLayoutEdges(nodes, edges, 'orthogonal').edges).toEqual(callers.map((n) => edge(n.id, 'gateway')));
  });

  it.each(['orthogonal', 'bezier'] as const)('joins staggered arrivals and seven departures independently in %s', async routingMode => {
    const callers = [node('a', -340, -430), node('b', 20, -335), node('c', 355, -240)];
    const services = Array.from({ length: 7 }, (_, i) => node('s' + i, (i - 3) * 234, 240 + (i % 4) * 74));
    const nodes = [node('gateway', 0, 0), ...callers, ...services];
    const inward = callers.map(n => edge(n.id, 'gateway', 'left', 'right'));
    const outward = services.map((n, i) => edge('gateway', n.id, i < 3 ? 'left' : 'right', 'top'));
    const graph = { nodes, edges: [...inward, ...outward], routingMode, edgesOnly: true };
    const original = structuredClone(graph);
    const result = await optimizeLayout(graph);
    const paths = routeGraphEdges(result.edges, resolveNodeBoxMap(nodes), routingMode);
    for (const group of [inward, outward]) {
      const ids = group.map(e => e.id);
      for (const id of ids) expect(paths.get(id)?.bundle?.ids).toEqual(ids);
    }
    expect(result.nodes).toEqual(nodes);
    expect(graph).toEqual(original);
    expect(await optimizeLayout({ ...graph, ...result })).toEqual(result);
  });

  it('retains the bypass, manual bend and separate protocol while aligning the other exits', () => {
    const boxes = resolveNodeBoxMap([
      node('g', 0, 0), node('a', -350, 240), node('b', 0, 320),
      node('wall', 330, 250), node('behind', 330, 480), node('manual', 640, 340), node('db', 940, 280),
    ]);
    const separate = [
      edge('g', 'behind', 'right', 'left'),
      { ...edge('g', 'manual', 'right', 'left'), data: { bendOffset: 25 } },
      { ...edge('g', 'db', 'right', 'left'), data: { protocol: 'TCP', port: '5432' } },
    ];
    const edges = [edge('g', 'a', 'left'), edge('g', 'b', 'right'), ...separate];
    const aligned = alignBundlePorts(boxes, edges, 'orthogonal');
    expect(aligned).toEqual([edge('g', 'a'), edge('g', 'b'), ...separate]);
    expect(routeGraphEdges(aligned, boxes, 'orthogonal').get('g-a')?.bundle?.ids).toEqual(['g-a', 'g-b']);
  });

  it('keeps a gateway fan-out together when some calls bypass the first row', () => {
    const row = Array.from({ length: 4 }, (_, i) => node(String(i), i * 215, 188));
    const nodes = [node('g', 600, 0), ...row, node('middle', 370, 376), node('user', 180, 564), node('assets', 675, 564)];
    const edges = [...row.map(n => edge('g', n.id)), edge('g', 'user'), edge('g', 'assets')];
    const result = optimizeLayoutEdges(nodes, edges, 'orthogonal').edges;
    expect(result.slice(0, row.length)).toEqual(edges.slice(0, row.length));
    expect(result.at(-1)?.sourceHandle).toBe('right');
  });

  it('rechecks elbows when parallel links switch to a shared side port', () => {
    const nodes = [node('a', 0, 0), node('b', 0, 336), node('c', 232, 336), node('d', 464, 336), node('e', 0, 504)];
    const edges = [edge('e', 'c'), edge('d', 'b'), edge('d', 'a'), { ...edge('d', 'b'), id: 'parallel' }];
    const next = optimizeLayoutEdges(nodes, edges, 'bezier').edges;
    expect(next[2]).toEqual(edge('d', 'a', 'top', 'right'));
    expect(optimizeLayoutEdges(nodes, next, 'bezier').edges).toEqual(next);
  });

  it('is stable across repeated runs on a dense fan-in and fan-out graph', () => {
    const nodes = [node('gateway', 0, 0)];
    const edges: ArchGraphEdge[] = [];
    for (let i = 0; i < 60; i++) {
      nodes.push(node('in' + i, (i % 15 - 7) * 224, -180 * (1 + Math.floor(i / 15))));
      nodes.push(node('out' + i, (i % 15 - 7) * 224, 180 * (1 + Math.floor(i / 15))));
      edges.push(edge('in' + i, 'gateway', 'top', 'bottom'), edge('gateway', 'out' + i, 'top', 'bottom'));
    }
    const next = optimizeLayoutEdges(nodes, edges, 'orthogonal').edges;
    expect(scoreLayoutEdges(resolveNodeBoxMap(nodes), next, 'orthogonal')).toBeLessThan(scoreLayoutEdges(resolveNodeBoxMap(nodes), edges, 'orthogonal'));
    expect(optimizeLayoutEdges(nodes, next, 'orthogonal').edges).toEqual(next);
  });
});
