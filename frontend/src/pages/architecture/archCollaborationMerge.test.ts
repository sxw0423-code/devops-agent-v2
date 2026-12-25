import { describe, expect, it } from 'vitest';
import type { ArchGraphData, ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { cleanDraft, draftKey, mergeDraft } from './archCollaborationMerge';

const node = (id: string, data: ArchGraphNode['data'] = {}): ArchGraphNode => ({
  id, type: 'service', position: { x: 0, y: 0 }, data: { label: id, ...data },
});
const edge = (source: string, target: string): ArchGraphEdge => ({ id: 'e', source, target });
const graph = (nodes: ArchGraphNode[], edges: ArchGraphEdge[] = []): ArchGraphData => ({ nodes, edges });

describe('architecture draft merge', () => {
  it('ignores transient state, backfills and key order, and sends only authored fields and dimensions', () => {
    const a = node('a', { attrs: { port: 80, protocol: 'http' } });
    const display = { ...node('a', { attrs: { protocol: 'http', port: 80 }, _hover: true, resolved: { hosts: [] } }),
      measured: { width: 135 }, dragging: true, resizing: false, selected: true };
    const e = { ...edge('a', 'b'), selected: true, data: { _flowCycle: 3, order: 2 } };
    const local = graph([node('b'), display], [e]);
    const base = graph([a, node('b')], [{ ...edge('a', 'b'), data: { order: 2 } }]);
    expect(draftKey(local)).toBe(draftKey(base));
    expect(cleanDraft(local)).toEqual(graph([node('b'), { ...a, measured: display.measured }], base.edges));
    expect(draftKey(graph([display, node('b')], [{ ...e, layoutRoute: { sourceHandle: 'top', targetHandle: 'left' } }]))).not.toBe(draftKey(base));
    expect(display.selected).toBe(true);
  });

  it('combines independent edits, additions, and the latest resource data without moving local selection', () => {
    const base = graph([node('a'), node('b')], [edge('a', 'b')]);
    const local = graph([{ ...node('a', { label: '新名称' }), selected: true, measured: { width: 165 } }, node('b'), node('c')],
      [{ ...edge('a', 'b'), label: '调用' }]);
    const remote = graph([{ ...node('a', { note: '远端', resolved: { hosts: ['h'] } }), position: { x: 5, y: 40 } }, node('b'), node('d')],
      [{ ...edge('a', 'b'), data: { port: '443' } }]);
    const merged = mergeDraft(base, local, remote);
    expect(merged.conflicts).toEqual([]);
    expect(merged.graph.nodes[0]).toMatchObject({
      data: { label: '新名称', note: '远端', resolved: { hosts: ['h'] } }, selected: true, measured: { width: 165 }, position: { x: 5, y: 40 },
    });
    expect(merged.graph.edges[0]).toMatchObject({ label: '调用', data: { port: '443' } });
    expect(merged.graph.nodes.map(n => n.id)).toEqual(['a', 'b', 'd', 'c']);
    expect(draftKey(merged.graph)).toEqual(draftKey(mergeDraft(base, remote, local).graph));
  });

  it('lets the user resolve just divergent properties and does not overwrite other edits', () => {
    const b = graph([node('订单')]);
    const l = graph([node('订单', { label: '结算', note: '我的备注' })]);
    const r = graph([node('订单', { label: '支付', description: '远程说明' })]);
    expect(mergeDraft(b, l, r).conflicts).toEqual([expect.stringMatching(/订单.*名称.*结算.*支付/)]);
    expect(mergeDraft(b, l, r).graph.nodes[0].data).toMatchObject({ label: '结算', description: '远程说明' });
    expect(mergeDraft(b, l, r, 'remote').graph.nodes[0].data).toMatchObject({ label: '支付', note: '我的备注' });
    expect(mergeDraft(b, l, l).conflicts).toEqual([]);
  });

  it('resolves parent and relative position together and preserves the independent node name', () => {
    const container = { ...node('dc'), type: 'datacenter' as const };
    const b = graph([container, node('api')]);
    const l = graph([container, { ...node('api'), position: { x: 300, y: 500 } }]);
    const r = graph([container, { ...node('api', { label: '请求' }), parentId: 'dc', position: { x: 10, y: 25 } }]);
    const { graph: merged, conflicts } = mergeDraft(b, l, r);
    expect(conflicts).toHaveLength(1);
    expect(merged.nodes[1]).toMatchObject({ parentId: undefined, position: l.nodes[1].position, data: { label: '请求' } });
    expect(mergeDraft(b, l, r, 'remote').graph.nodes[1]).toMatchObject(r.nodes[1]);
  });

  it('removes deleted objects unless the other editor changed them', () => {
    const b = graph([node('a'), node('b')], [edge('a', 'b')]);
    const r = graph([node('b')]);
    expect(mergeDraft(b, b, r)).toEqual({ graph: r, conflicts: [] });
    const l = graph([node('a', { note: '保留' }), node('b')], b.edges);
    expect(mergeDraft(b, l, r).conflicts).toHaveLength(1);
    expect(mergeDraft(b, l, r).graph.nodes.find(n => n.id === 'a')?.data.note).toBe('保留');
    expect(mergeDraft(b, l, r).graph.edges).toEqual([]);
    expect(mergeDraft(b, l, r, 'remote').graph).toEqual(r);
  });

  it('reports deleting an endpoint while a collaborator creates a link and keeps the chosen side coherent', () => {
    const b = graph([node('a'), node('b')]);
    const l = graph([node('a')]);
    const r = graph(b.nodes, [edge('a', 'b')]);
    expect(mergeDraft(b, l, r).conflicts).toEqual([expect.stringMatching(/连线.*已删除/)]);
    expect(mergeDraft(b, l, r).graph).toEqual(l);
    expect(mergeDraft(b, l, r, 'remote').graph).toEqual(r);
    expect(mergeDraft(b, r, l).graph).toEqual(r);
  });

  it('combines service link additions without reviving deleted relations', () => {
    const links = (...ids: string[]) => graph([node('service', { linked_external_node_ids: ids }),
      ...['a', 'b', 'c'].map(id => ({ ...node(id), type: 'external' as const }))]);
    const result = mergeDraft(links('a'), links('b'), links('a', 'c'));
    expect(result.conflicts).toEqual([]);
    expect(result.graph.nodes[0].data.linked_external_node_ids.sort()).toEqual(['b', 'c']);
  });

  it('keeps connection endpoints coherent when one author deletes a node and the other reconnects to it', () => {
    const a = node('a'), b = node('b'), c = node('c');
    const original = graph([a, b, c], [edge('a', 'b')]);
    const left = graph([a, b], [edge('a', 'b')]);
    const right = graph([a, c], [{ ...edge('a', 'c'), label: 'RPC' }]);
    const merged = mergeDraft(original, left, right);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.graph.nodes).toEqual(left.nodes);
    expect(merged.graph.edges[0]).toMatchObject({ target: 'b', label: 'RPC' });
    expect(draftKey(mergeDraft(original, left, right, 'remote').graph)).toBe(draftKey(right));
  });

  it('does not combine an old bend with a new endpoint or revive a removed linked-system backfill', () => {
    const linked: ArchGraphNode = {
      ...node('ext', { linked_system_id: 'erp', linked_service_ids: ['svc'], resolved: { linked_system: { id: 'erp' } } }),
      type: 'external',
    };
    const base = graph([linked, node('api'), node('db')], [edge('api', 'ext')]);
    const local = graph(base.nodes, [{ ...edge('api', 'ext'), data: { bendOffset: 40, protocol: 'HTTP' } }]);
    const remote = graph([{ ...linked, data: { label: 'ext' } }, node('api'), node('db')], [edge('api', 'db')]);
    const result = mergeDraft(base, local, remote, 'remote');
    expect(result.conflicts).toHaveLength(1);
    expect(result.graph.nodes[0].data).toEqual({ label: 'ext' });
    expect(result.graph.edges[0]).toMatchObject({ target: 'db', data: { protocol: 'HTTP' } });
    expect(result.graph.edges[0].data?.bendOffset).toBeUndefined();
  });

  it('retains a newly added child at its absolute coordinates if the parent deletion wins', () => {
    const dc = { ...node('dc'), type: 'datacenter' as const, position: { x: 200, y: 340 } };
    const r = graph([dc, { ...node('n'), parentId: 'dc', position: { x: 30, y: 50 } }]);
    const merged = mergeDraft(graph([dc]), graph([]), r);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.graph.nodes).toEqual([{ ...node('n'), position: { x: 230, y: 390 } }]);
    expect(mergeDraft(graph([dc]), graph([]), r, 'remote').graph).toEqual(r);
  });
});
