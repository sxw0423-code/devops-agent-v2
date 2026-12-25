import { describe, expect, it } from 'vitest';
import type { ArchGraphData, ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { collapseArchitecture, traceArchitecture } from './archGraphViews';
import { resolveAbsolutePos, resolveArchNodeSize, resolveEdgeLinkScope, resolveLayoutEdge } from './archMeta';

function node(id: string, type: ArchGraphNode['type'] = 'service', parentId?: string): ArchGraphNode {
  return { id, type, parentId, position: { x: 20, y: 24 }, data: { label: id } };
}

function edge(source: string, target: string, data?: ArchGraphEdge['data']): ArchGraphEdge {
  return { id: source + '-' + target, source, target, data };
}

function service(id: string, ...linked: string[]) {
  return { ...node(id), data: { linked_middleware_node_ids: linked } };
}

describe('collapsed architecture', () => {
  it('projects child endpoints onto their visible layers and leaves the canonical graph untouched', () => {
    const graph: ArchGraphData = {
      nodes: [
        node('dc', 'datacenter'), node('api', 'service', 'dc'),
        { ...node('cache', 'middleware_layer', 'dc'), width: 600, height: 310, style: { color: 'red' } },
        node('a', 'middleware', 'cache'), node('b', 'storage', 'cache'),
        node('outside', 'external_layer'), node('partner', 'external', 'outside'),
      ],
      edges: [
        { ...edge('api', 'a', { bendOffset: 88, protocol: 'TLS' }), layoutRoute: { sourceHandle: 'left', targetHandle: 'top' } },
        edge('api', 'b'), edge('a', 'b'), edge('a', 'cache'), edge('partner', 'b'), edge('api', 'api'),
      ],
    };
    const original = structuredClone(graph);
    const { nodes, edges } = collapseArchitecture(graph, new Set(['dc', 'cache', 'outside', 'missing']));
    expect(nodes.map(n => n.id)).toEqual(['dc', 'api', 'cache', 'outside']);
    expect(nodes[1]).toBe(graph.nodes[1]);
    expect(nodes[2]).toMatchObject({
      position: graph.nodes[2].position, parentId: 'dc', width: 200, height: 64, style: { color: 'red', width: 200 },
      measured: { width: 200, height: 64 }, data: { label: 'cache', _childCount: 2, _collapsed: true },
    });
    expect(resolveAbsolutePos(nodes[2], new Map(nodes.map(n => [n.id, n])))).toEqual({ x: 40, y: 48 });
    expect(edges.map(e => [e.id, e.source, e.target])).toEqual([
      ['api-a', 'api', 'cache'], ['api-b', 'api', 'cache'], ['partner-b', 'outside', 'cache'], ['api-api', 'api', 'api'],
    ]);
    expect(edges[0].layoutRoute).toBeUndefined();
    expect(edges[0].data).toEqual({ protocol: 'TLS' });
    expect(resolveEdgeLinkScope(edges[2], new Map(nodes.map(n => [n.id, n])))).toBe('external');
    expect(collapseArchitecture(graph, new Set())).toBe(graph);
    expect(graph).toEqual(original);
  });

  it('uses the outer visible endpoint for nested groups independent of node ordering', () => {
    const graph = {
      nodes: [node('leaf', 'storage', 'inner'), node('inner', 'middleware_layer', 'outer'), node('outer', 'middleware_layer'), node('api')],
      edges: [edge('api', 'leaf'), edge('leaf', 'outer')],
    };
    const outer = collapseArchitecture(graph, new Set(['outer', 'inner']));
    expect(outer.edges).toHaveLength(1);
    expect(outer.edges[0].target).toBe('outer');
    expect(collapseArchitecture(graph, new Set(['inner'])).edges[0].target).toBe('inner');
  });

  it('recomputes an existing layer edge when the layer shrinks', () => {
    const graph = {
      nodes: [node('external', 'external_layer'), { ...node('api'), position: { x: 20, y: 280 } }],
      edges: [{ ...edge('external', 'api'), layoutRoute: { sourceHandle: 'left', targetHandle: 'right' } }],
    };
    const view = collapseArchitecture(graph, new Set(['external']));
    expect(resolveLayoutEdge(view.edges[0])).toMatchObject({ sourceHandle: 'bottom', targetHandle: 'top' });
    expect(graph.edges[0].layoutRoute.sourceHandle).toBe('left');
  });
});

describe('traceArchitecture', () => {
  it('keeps the contents of a connected data centre without following unrelated members or duplicating endpoints', () => {
    const graph = {
      nodes: [node('entry', 'domain'), node('api', 'service', 'dc'), node('db', 'middleware', 'layer'),
        node('idle', 'service', 'dc'), node('layer', 'middleware_layer', 'dc'),
        { ...node('dc', 'datacenter'), data: { label: '主中心', description: '生产' } },
        node('dr', 'datacenter'), node('backup', 'service', 'dr'), node('unrelated')],
      edges: [edge('entry', 'api'), edge('entry', 'db'), edge('entry', 'dc'), edge('dc', 'dr'),
        edge('idle', 'unrelated'), edge('idle', 'api')],
    };
    const before = structuredClone(graph);
    const first = traceArchitecture(graph, 'entry', 'down', 1);
    expect(first.downstreamIds).toEqual(new Set(['api', 'db', 'dc']));
    expect(first.graph.edges.map(e => e.id)).toEqual(['entry-api', 'entry-db', 'entry-dc']);
    expect(first.graph.edges[0]).toMatchObject({ sourceHandle: 'bottom', targetHandle: 'right' });
    expect(first.graph.edges[2]).toMatchObject({ sourceHandle: 'bottom', targetHandle: 'top' });
    expect(first.graph.nodes.map(n => n.id).sort()).toEqual(['api', 'db', 'dc', 'entry', 'idle', 'layer']);
    const trace = traceArchitecture(graph, 'entry', 'down', 'all');
    expect(trace.downstreamIds).toEqual(new Set(['api', 'db', 'dc', 'dr']));
    expect(trace.graph.edges.at(-1)).toMatchObject({ source: 'dc', target: 'dr', data: { linkScope: 'cross_center' } });
    const { nodes } = trace.graph;
    expect(nodes.map(n => n.id).sort()).toEqual(['api', 'backup', 'db', 'dc', 'dr', 'entry', 'idle', 'layer']);
    for (const [id, parent] of Object.entries({ api: 'dc', idle: 'dc', layer: 'dc', db: 'layer', backup: 'dr' })) {
      const member = nodes.find(n => n.id === id)!;
      const frame = nodes.find(n => n.id === parent)!;
      expect(member.parentId).toBe(parent);
      expect(nodes.indexOf(frame)).toBeLessThan(nodes.indexOf(member));
      expect(member.position.x + resolveArchNodeSize(member).w).toBeLessThan(frame.width!);
      expect(member.position.y + resolveArchNodeSize(member).h).toBeLessThan(frame.height!);
      if (parent === 'dc') expect(member.position.y).toBeGreaterThanOrEqual(86);
    }
    expect(nodes.find(n => n.id === 'dr')!.width).toBeGreaterThanOrEqual(360);
    expect(nodes.find(n => n.id === 'dr')!.height).toBeGreaterThanOrEqual(240);
    expect(graph).toEqual(before);
  });

  it('explores real centre and member calls at the same depth and keeps internal calls on their authored endpoints', () => {
    const graph = {
      nodes: [node('dc', 'datacenter'), node('a', 'service', 'dc'), node('b', 'service', 'dc'),
        node('in'), node('out'), node('next'), node('other')],
      edges: [edge('in', 'a'), edge('a', 'b'), edge('b', 'out'), edge('out', 'next'), edge('other', 'out')],
    };
    const up = traceArchitecture(graph, 'dc', 'up', 1);
    expect(up.upstreamIds).toEqual(new Set(['in']));
    expect(up.graph.edges.map(e => e.id)).toEqual(['in-a', 'a-b']);
    const down = traceArchitecture(graph, 'dc', 'down', 1);
    expect(down.downstreamIds).toEqual(new Set(['out']));
    expect(down.graph.edges.map(e => e.id)).toEqual(['a-b', 'b-out']);
    const all = traceArchitecture(graph, 'dc', 'both', 2);
    expect(all.graph.edges.map(e => e.id)).toEqual(['in-a', 'a-b', 'b-out', 'out-next']);
    expect(all.graph.nodes.filter(n => n.parentId === 'dc').map(n => n.id)).toEqual(['a', 'b']);
    const isolated = traceArchitecture({ nodes: graph.nodes, edges: [] }, 'dc', 'both', 'all');
    expect(isolated.graph.nodes.map(n => n.id)).toEqual(['dc', 'a', 'b']);
    expect(isolated.graph.edges).toEqual([]);
    expect(isolated.upstreamIds.size + isolated.downstreamIds.size).toBe(0);
  });

  it('shows the complete centre from a domain but only the connected subset from a service', () => {
    const graph = {
      nodes: [
        node('domain', 'domain'),
        { ...node('api'), data: { linked_middleware_node_ids: ['db'], linked_external_node_ids: ['partner'] } },
        node('dc', 'datacenter'), { ...node('layer', 'middleware_layer', 'dc'), position: { x: 20, y: 270 } },
        node('db', 'middleware', 'layer'), node('file', 'storage', 'layer'), node('peer', 'external_layer', 'dc'),
        node('partner', 'external', 'peer'), node('worker', 'service', 'dc'),
      ],
      edges: [edge('domain', 'api'), edge('api', 'dc'), edge('api', 'layer')],
    };
    const result = traceArchitecture(graph, 'domain', 'down', 2);
    const shown = new Map(result.graph.nodes.map(n => [n.id, n]));
    expect(shown.get('worker')!.position.y).toBeLessThan(shown.get('layer')!.position.y);
    expect(shown.get('file')?.parentId).toBe('layer');
    expect(shown.get('partner')?.parentId).toBe('peer');
    expect(result.associations).toEqual([]);
    expect(result.graph.edges.map(e => e.id)).toEqual(['domain-api', 'api-dc', 'api-layer']);
    const focused = traceArchitecture(graph, 'api', 'down', 1);
    expect(focused.graph.nodes.map(n => n.id).sort()).toEqual(['api', 'db', 'dc', 'layer']);
    expect(focused.graph.edges.map(e => e.id)).toEqual(['api-dc', 'api-layer']);
    expect(focused.associations.map(a => a.node.id)).toEqual(['partner']);
  });

  it('keeps all shortest directional branches and rejects sideways links, unrelated callers and missing endpoints', () => {
    const graph = {
      nodes: ['entry', 'parent', 'svc', 'left', 'right', 'shared', 'other', 'end'].map(id => node(id)),
      edges: [
        edge('entry', 'parent'), edge('parent', 'svc'), edge('svc', 'left'), edge('svc', 'right'),
        edge('left', 'shared'), edge('right', 'shared'), edge('shared', 'end'), edge('other', 'shared'),
        edge('parent', 'right'), edge('left', 'right'), edge('svc', 'svc'), edge('missing', 'svc'),
      ],
    };
    expect(traceArchitecture(graph, 'svc', 'up', 1).graph.edges.map(e => e.id)).toEqual(['parent-svc']);
    expect(traceArchitecture(graph, 'svc', 'down', 1).graph.edges.map(e => e.id)).toEqual(['svc-left', 'svc-right']);
    const result = traceArchitecture(graph, 'svc', 'both', 2);
    expect(result.graph.edges.map(e => e.id)).toEqual(graph.edges.slice(0, 6).map(e => e.id));
    expect(result.upstreamIds).toEqual(new Set(['parent', 'entry']));
    expect(result.downstreamIds).toEqual(new Set(['left', 'right', 'shared']));
    expect(traceArchitecture(graph, 'svc', 'down', 'all').downstreamIds).toEqual(new Set(['left', 'right', 'shared', 'end']));
    expect(traceArchitecture(graph, 'missing', 'up', 1).graph).toEqual({ nodes: [], edges: [] });
  });

  it('walks both sides of a bidirectional neighbour, terminates cycles, and retains parallel links', () => {
    const graph = {
      nodes: ['a', 'b', 'before', 'after'].map(id => node(id)),
      edges: [
        edge('a', 'b', { direction: 'bidirectional' }), edge('before', 'b'), edge('b', 'after'),
        { ...edge('b', 'after'), id: 'copy' }, edge('after', 'a'),
      ],
    };
    const result = traceArchitecture(graph, 'a', 'both', 'all');
    expect(result.upstreamIds).toEqual(new Set(['b', 'before', 'after']));
    expect(result.downstreamIds).toEqual(new Set(['b', 'after']));
    expect(result.graph.nodes).toHaveLength(4);
    expect(result.graph.edges.map(e => e.id)).toEqual(graph.edges.map(e => e.id));
  });

  it('keeps the participating services in their own centres with the original cross-centre call', () => {
    const graph: ArchGraphData = {
      nodes: [node('dc', 'datacenter'), node('dr', 'datacenter'), node('svc', 'service', 'dc'), node('sink', 'service', 'dr'),
        node('unrelated', 'service', 'dc'), node('unused', 'service', 'dr')],
      edges: [{ ...edge('svc', 'sink', { bendOffset: 65, crossCenterKind: 'traffic' }),
        layoutRoute: { sourceHandle: 'left', targetHandle: 'right' } }],
    };
    const before = structuredClone(graph);
    const { graph: view, upstreamIds } = traceArchitecture(graph, 'sink', 'up', 1);
    expect(upstreamIds).toEqual(new Set(['svc']));
    expect(view.nodes.map(n => [n.id, n.parentId])).toEqual([
      ['dc', undefined], ['dr', undefined], ['svc', 'dc'], ['sink', 'dr'],
    ]);
    const shown = new Map(view.nodes.map(n => [n.id, n]));
    expect(resolveAbsolutePos(shown.get('svc')!, shown).y).toBeLessThan(resolveAbsolutePos(shown.get('sink')!, shown).y);
    expect(resolveLayoutEdge(view.edges[0])).toMatchObject({
      source: 'svc', target: 'sink',
      sourceHandle: 'bottom', targetHandle: 'top', data: { linkScope: 'cross_center', crossCenterKind: 'traffic' },
    });
    expect(view.edges[0].data?.bendOffset).toBeUndefined();
    expect(graph).toEqual(before);
  });

  it('limits each service frame to the selected direction and depth without walking the frame or its neighbours', () => {
    const graph = {
      nodes: [node('dc', 'datacenter'), node('dr', 'datacenter'), node('remote', 'service', 'dr'),
        ...['pay', 'order', 'entry', 'idle'].map(id => node(id, 'service', 'dc')), node('unrelated')],
      edges: [edge('entry', 'order'), edge('order', 'pay'), edge('pay', 'remote'), edge('idle', 'pay'), edge('dc', 'unrelated')],
    };
    const before = structuredClone(graph);
    const one = traceArchitecture(graph, 'order', 'both', 1);
    const byId = new Map(one.graph.nodes.map(n => [n.id, n]));
    expect([...byId.keys()].sort()).toEqual(['dc', 'entry', 'order', 'pay']);
    for (const id of ['entry', 'order', 'pay']) expect(byId.get(id)?.parentId).toBe('dc');
    expect(byId.get('entry')!.position.y).toBeLessThan(byId.get('order')!.position.y);
    expect(byId.get('order')!.position.y).toBeLessThan(byId.get('pay')!.position.y);
    expect(one.graph.edges.map(e => e.id)).toEqual(['entry-order', 'order-pay']);
    expect(traceArchitecture(graph, 'order', 'up', 1).graph.nodes.map(n => n.id).sort()).toEqual(['dc', 'entry', 'order']);
    const down = traceArchitecture(graph, 'order', 'down', 'all');
    expect(down.downstreamIds).toEqual(new Set(['pay', 'remote']));
    expect(down.graph.nodes.map(n => n.id).sort()).toEqual(['dc', 'dr', 'order', 'pay', 'remote']);
    expect(down.graph.edges.map(e => e.id)).toEqual(['order-pay', 'pay-remote']);
    const isolated = traceArchitecture(graph, 'remote', 'down', 1);
    expect(isolated.graph.nodes.map(n => n.id)).toEqual(['dr', 'remote']);
    expect(isolated.graph.edges).toEqual([]);
    const centre = traceArchitecture(graph, 'dc', 'both', 1);
    expect(centre.graph.nodes.some(n => n.id === 'idle')).toBe(true);
    expect(centre.graph.edges.some(e => e.id === 'dc-unrelated')).toBe(true);
    expect(graph).toEqual(before);
  });

  it('keeps a directly wired centre once and includes only the linked resources of its visible service', () => {
    const graph = {
      nodes: [node('entry'), node('dc', 'datacenter'), { ...service('api', 'db'), parentId: 'dc' },
        node('idle', 'service', 'dc'), node('layer', 'middleware_layer', 'dc'),
        node('db', 'middleware', 'layer'), node('other', 'middleware', 'layer')],
      edges: [edge('entry', 'dc'), edge('entry', 'api'), edge('idle', 'other')],
    };
    const before = structuredClone(graph);
    const result = traceArchitecture(graph, 'entry', 'down', 1);
    expect(result.graph.nodes.map(n => [n.id, n.parentId])).toEqual([
      ['entry', undefined], ['dc', undefined], ['api', 'dc'], ['layer', 'dc'], ['db', 'layer'],
    ]);
    expect(result.downstreamIds).toEqual(new Set(['dc', 'api']));
    expect(result.graph.edges.map(e => [e.source, e.target])).toEqual([['entry', 'dc'], ['entry', 'api'], ['api', 'db']]);
    expect(result.associationEdgeCount).toBe(1);
    expect(graph).toEqual(before);
  });

  it('draws each shared resource once, reuses actual calls and never follows generated links', () => {
    const graph = {
      nodes: [
        service('a', 'layer', 'redis', 'redis', 'missing', 'peer'), service('b', 'redis', 'file'), service('other', 'cache'),
        node('layer', 'middleware_layer'), node('redis', 'middleware', 'layer'), node('file', 'storage', 'layer'),
        node('cache', 'middleware'), node('peer', 'external'),
      ],
      edges: [edge('a', 'b'), edge('b', 'file', { protocol: 'NFS' }), edge('redis', 'other')],
    };
    const original = structuredClone(graph);
    const trace = traceArchitecture(graph, 'a', 'down', 'all');
    expect(trace.associations).toEqual([]);
    expect(trace.graph.nodes.filter(n => n.type !== 'middleware_layer').map(n => n.id).sort()).toEqual(['a', 'b', 'file', 'redis']);
    expect(trace.graph.edges).toHaveLength(5);
    expect(trace.graph.edges.find(e => e.id === 'b-file')).toMatchObject(graph.edges[1]);
    expect(trace.graph.edges.filter(e => e.data?.lineStyle === 'dashed').map(e => [e.source, e.target]).sort())
      .toEqual([['a', 'file'], ['a', 'redis'], ['b', 'redis']]);
    expect(trace.associationEdgeCount).toBe(3);
    expect(new Set(trace.graph.edges.map(e => e.id)).size).toBe(trace.graph.edges.length);
    expect(trace.downstreamIds).toEqual(new Set(['b', 'file']));
    expect(graph).toEqual(original);
  });

  it('keeps existing resource links between visible nodes and respects filters on real calls', () => {
    const graph = {
      nodes: [node('entry'), service('api', 'db', 'cache'), node('db', 'middleware'), node('cache', 'middleware')],
      edges: [edge('entry', 'api'), edge('entry', 'db'), edge('api', 'db')],
    };
    const down = traceArchitecture(graph, 'entry', 'down', 1);
    expect(down.graph.edges.filter(e => e.source === 'api' && e.target === 'db').map(e => e.id)).toEqual(['api-db']);
    expect(down.graph.edges.find(e => e.target === 'cache')).toMatchObject({ source: 'api', data: { lineStyle: 'dashed' } });
    expect(down.downstreamIds).toEqual(new Set(['api', 'db']));
    const up = traceArchitecture(graph, 'api', 'up', 1);
    expect(up.graph.edges.some(e => e.target === 'db')).toBe(false);
  });

  it('traces configured links in reverse from individual middleware, storage and their layer', () => {
    const graph = {
      nodes: [
        service('a', 'layer', 'redis'), service('b', 'redis'), service('c', 'file'),
        node('layer', 'middleware_layer'), node('redis', 'middleware', 'layer'), node('file', 'storage', 'layer'),
      ],
      edges: [],
    };
    for (const [id, expected] of Object.entries({
      redis: [['a', 'redis'], ['b', 'redis']],
      file: [['a', 'file'], ['c', 'file']],
      layer: [['a', 'file'], ['a', 'redis'], ['b', 'redis'], ['c', 'file']],
    })) {
      const reverse = traceArchitecture(graph, id, 'both', 1);
      expect(reverse.graph.edges.map(e => [e.source, e.target]).sort()).toEqual(expected);
      expect(reverse.graph.nodes.filter(n => n.type === 'service').map(n => n.id).sort())
        .toEqual([...new Set(expected.map(([source]) => source))]);
      expect(reverse.upstreamIds.size + reverse.downstreamIds.size).toBe(0);
      expect(reverse.associations).toEqual([]);
    }
  });

  it('expands an already wired middleware layer without extra lines to its members', () => {
    const graph = {
      nodes: [
        service('api', 'layer'), node('layer', 'middleware_layer'),
        node('db', 'middleware', 'layer'), node('fs', 'storage', 'layer'),
      ],
      edges: [edge('api', 'layer')],
    };
    for (const anchor of ['api', 'layer']) {
      const trace = traceArchitecture(graph, anchor, 'both', 1);
      expect(trace.graph.nodes.filter(n => n.parentId === 'layer').map(n => n.id).sort()).toEqual(['db', 'fs']);
      expect(trace.graph.edges.map(e => e.id)).toEqual(['api-layer']);
      expect(trace.associationEdgeCount).toBe(0);
      expect(trace.associations).toEqual([]);
    }
    const reverse = traceArchitecture(graph, 'db', 'both', 1);
    expect(reverse.graph.nodes.map(n => n.id)).toEqual(['api', 'db']);
    expect(reverse.graph.edges).toMatchObject([{ id: 'api-layer', source: 'api', target: 'db' }]);
    expect(reverse.associationEdgeCount).toBe(0);
    expect(graph.edges[0].target).toBe('layer');
    const linked = { ...graph, nodes: [service('api', 'db'), ...graph.nodes.slice(1)] };
    const subset = traceArchitecture(linked, 'api', 'both', 1);
    expect(subset.graph.nodes.map(n => n.id)).toEqual(['api', 'layer', 'db']);
    expect(subset.graph.edges.map(e => e.id)).toEqual(['api-layer']);
  });

  it('wraps a wide rank and places measured cards without overlap or dependence on edge order', () => {
    const children = Array.from({ length: 80 }, (_, i) => ({ ...node('s' + i), measured: { width: 180 + i, height: 100 + i } }));
    const nodes = [node('gw'), ...children];
    const edges = children.map(n => edge('gw', n.id));
    const view = traceArchitecture({ nodes, edges }, 'gw', 'both', 1).graph;
    const reverse = traceArchitecture({ nodes, edges: [...edges].reverse() }, 'gw', 'both', 1).graph;
    expect(view.nodes).toEqual(reverse.nodes);
    expect(new Set(view.nodes.map(n => n.position.y)).size).toBeGreaterThan(2);
    expect(Math.max(...view.nodes.map(n => Math.abs(n.position.x)))).toBeLessThan(2500);
    const boxes = view.nodes.map(n => ({ ...n.position, ...resolveArchNodeSize(n) }));
    const overlap = boxes.some((a, i) => boxes.slice(0, i).some(b =>
      a.x < b.x + b.w && a.y < b.y + b.h && b.x < a.x + a.w && b.y < a.y + a.h));
    expect(overlap).toBe(false);
  });

  it('reserves space for inline service lists before the first measurement and uses the measured height afterwards', () => {
    const host = { ...node('host', 'host_container'), data: { services: Array.from({ length: 10 }, () => ({ name: 'api' })) } };
    const traceHost = (source: ArchGraphNode) =>
      traceArchitecture({ nodes: [source, node('next')], edges: [edge('host', 'next')] }, 'host', 'down', 1).graph.nodes;
    const first = traceHost(host);
    expect(host.measured).toBeUndefined();
    expect(first[1].position.y).toBeGreaterThan(350);
    const measured = traceHost({ ...host, measured: { width: 184, height: 514 } });
    expect(measured[1].position.y).toBeGreaterThan(514);
  });

  it('keeps a directly wired member inside the traced external layer without duplicating calls or associations', () => {
    const graph = {
      nodes: [
        { ...node('api'), data: { linked_external_node_ids: ['layer', 'a'] } },
        { ...node('layer', 'external_layer', 'dc'), width: 220, height: 130, data: { description: 'Partners' } },
        { ...node('a', 'external', 'layer'), measured: { width: 245, height: 110 } },
        node('b', 'external', 'layer'), node('dc', 'datacenter'), node('other'),
      ],
      edges: [edge('api', 'a'), edge('api', 'layer'), edge('b', 'other')],
    };
    const original = structuredClone(graph);
    const trace = traceArchitecture(graph, 'api', 'down', 'all');
    const [api, layer, a, b] = trace.graph.nodes;
    expect(trace.graph.nodes.map(n => n.id)).toEqual(['api', 'layer', 'a', 'b']);
    expect(layer.parentId).toBeUndefined();
    expect([a.parentId, b.parentId]).toEqual([layer.id, layer.id]);
    expect(a.position.y).toBeGreaterThan(52);
    expect(a.position.x + resolveArchNodeSize(a).w).toBeLessThan(b.position.x);
    expect(b.position.x + resolveArchNodeSize(b).w).toBeLessThan(layer.width!);
    expect(trace.graph.edges.map(e => [e.source, e.target])).toEqual([[api.id, a.id], [api.id, layer.id]]);
    expect(trace.downstreamIds).toEqual(new Set(['a', 'layer']));
    expect(trace.associations).toEqual([]);
    expect(graph).toEqual(original);
  });

  it('lists the four external components of an associated layer without inventing calls or crossing resource types', () => {
    const members = ['a', 'b', 'c', 'd'].map(id => node(id, 'external', 'layer'));
    const graph = {
      nodes: [
        { ...node('api'), data: {
          linked_external_node_ids: ['layer', 'a', 'missing', 'db'],
          linked_middleware_node_ids: ['other', 'layer'],
        } },
        node('layer', 'external_layer'), ...members, node('db', 'middleware'), node('other', 'external'),
        { ...node('client'), data: { linked_external_node_ids: ['a'] } },
        service('unrelated', 'a', 'layer'),
      ],
      edges: [],
    };
    const original = structuredClone(graph);
    const trace = traceArchitecture(graph, 'api', 'up', 1);
    expect(trace.graph.nodes.map(n => n.id)).toEqual(['api']);
    expect(trace.graph.edges).toEqual([]);
    expect(trace.associations).toEqual(members.map(node => ({ node, serviceIds: ['api'] })));
    for (const id of ['layer', 'a', 'b']) {
      const refs = traceArchitecture(graph, id, 'both', 2).associations;
      expect(refs.map(r => r.node.id)).toEqual(id === 'b' ? ['api'] : ['api', 'client']);
    }
    expect(graph).toEqual(original);
  });

  it('combines external references from visible services and omits components already on the route', () => {
    const graph = {
      nodes: [
        { ...node('api'), data: { linked_external_node_ids: ['layer'] } },
        { ...node('worker'), data: { linked_external_node_ids: ['b'] } },
        node('layer', 'external_layer'), node('a', 'external', 'layer'), node('b', 'external', 'layer'),
      ],
      edges: [edge('api', 'worker'), edge('worker', 'a')],
    };
    const trace = traceArchitecture(graph, 'api', 'down', 2);
    expect(trace.associations).toEqual([{ node: graph.nodes[4], serviceIds: ['api', 'worker'] }]);
    expect(trace.downstreamIds).toEqual(new Set(['worker', 'a']));
  });
});
