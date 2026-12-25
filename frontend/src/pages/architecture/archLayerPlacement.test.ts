import { describe, expect, it } from 'vitest';
import type { ArchGraphNode } from '@/api/types';
import { freeLayerSlot, splitMiddlewareLayer } from './archLayerPlacement';
import { traceArchitecture } from './archGraphViews';
import { resolveArchNodeSize } from './archMeta';

function node(id: string, type: ArchGraphNode['type'], parentId?: string): ArchGraphNode {
  return { id, type, parentId, position: { x: 32, y: 88 }, data: { label: id } };
}

describe('middleware layers', () => {
  const dc = node('dc', 'datacenter');
  const layer = node('shared', 'middleware_layer', dc.id);
  const children = Array.from({ length: 7 }, (_, i) => node('c' + i, i === 0 ? 'storage' : 'middleware', layer.id));
  const whole = { ...node('app', 'service'), data: { linked_middleware_node_ids: ['shared'] } };
  const direct = { ...node('worker', 'service'), data: { linked_middleware_node_ids: ['c0'] } };
  const nodes = [dc, layer, ...children, whole, direct];

  it('creates a sibling in the same data centre, preserves all dependencies and packs the selected nodes into rows', () => {
    const original = structuredClone(nodes);
    const ids = children.slice(0, 6).map(c => c.id);
    const next = splitMiddlewareLayer(nodes, layer.id, ids, 'split');
    const group = next.find(n => n.id === 'split')!;
    const moved = next.filter(n => n.parentId === group.id);
    expect(group.parentId).toBe(dc.id);
    expect(moved.map(n => n.id)).toEqual(ids);
    expect(new Set(moved.map(n => n.position.y)).size).toBeGreaterThan(1);
    expect(next.find(n => n.id === 'c6')?.parentId).toBe(layer.id);
    expect(next.find(n => n.id === 'app')!.data.linked_middleware_node_ids).toEqual(['shared', 'split']);
    expect(next.find(n => n.id === 'worker')).toEqual(direct);
    const edges = [{ id: 'e', source: 'app', target: 'c0' }];
    const trace = traceArchitecture({ nodes: next, edges }, 'app', 'down', 1);
    expect(trace.graph.edges).toContainEqual(expect.objectContaining(edges[0]));
    expect(trace.graph.edges.map(e => e.target).sort()).toEqual(children.map(c => c.id));
    expect(trace.associations).toEqual([]);
    const frame = resolveArchNodeSize(next[0]);
    expect(group.position.x + group.width!).toBeLessThan(frame.w);
    expect(group.position.y + group.height!).toBeLessThan(frame.h);
    expect(nodes).toEqual(original);
  });

  it('rejects a stale selection, an empty or total move, and other types of layer', () => {
    for (const ids of [[], ['c1', 'missing'], children.map(c => c.id)]) {
      expect(splitMiddlewareLayer(nodes, layer.id, ids, 'new')).toBe(nodes);
    }
    expect(splitMiddlewareLayer(nodes, dc.id, [layer.id], 'new')).toBe(nodes);
  });

  it('uses actual occupied rectangles when a layer expands after a drop', () => {
    const item = { ...children[0], position: { x: 16, y: 50 }, measured: { width: 315, height: 121 } };
    const slot = freeLayerSlot(layer, children[1], [item]);
    expect(slot.y).toBeGreaterThan(171);
    const peer = { ...layer, parentId: undefined };
    const below = { ...node('other', 'middleware_layer'), position: { x: 32, y: 340 } };
    const result = splitMiddlewareLayer([peer, below, ...children], peer.id, ['c4'], 'added');
    expect(result.find(n => n.id === 'added')!.position.y).toBeGreaterThan(340 + resolveArchNodeSize(below).h);
  });

  it('keeps a split layer beside its source when the same row has room', () => {
    const source = { ...layer, parentId: undefined };
    const peer = { ...node('peer', 'middleware_layer'), position: { x: 1024, y: 88 } };
    const below = { ...node('below', 'middleware_layer'), position: { x: 32, y: 340 } };
    const next = splitMiddlewareLayer([source, peer, below, ...children], source.id, ['c0', 'c1'], 'new');
    const added = next.find(n => n.id === 'new')!;
    expect(added.position.y).toBe(source.position.y);
    expect(added.position.x).toBeGreaterThan(source.position.x + resolveArchNodeSize(source).w);
    expect(added.position.x + added.width!).toBeLessThan(peer.position.x);
  });
});
