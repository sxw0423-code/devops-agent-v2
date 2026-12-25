import type { NodeChange } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import type { ArchGraphNode } from '@/api/types';
import { alignDrag } from './ArchAlignment';

function card(id: string, x: number, y: number, width = 164, height = 81, parentId?: string): ArchGraphNode {
  return { id, type: 'service', position: { x, y }, measured: { width, height }, parentId, data: {} };
}

const move = (id: string, x: number, y: number): NodeChange => ({
  type: 'position', dragging: true, id, position: { x, y },
});
const index = (...nodes: ArchGraphNode[]) => new Map(nodes.map(n => [n.id, n]));

describe('architecture drag alignment', () => {
  const dragged = card('drag', 600, 700);

  it('snaps each axis independently and keeps guides on the handles at fractional positions', () => {
    const nodes = index(dragged, card('above', 380, 20), card('left', 65, 183), card('farther', 378, 600));
    const change = move('drag', 383.1358490566038, 179.8641509433962);
    const snap = alignDrag([change], nodes, 0.96)!;
    expect(snap.positions.get('drag')).toEqual({ x: 380, y: 183 });
    expect(snap.guides).toEqual([
      { axis: 'x', at: 462, start: 20, end: 264 },
      { axis: 'y', at: 223.5, start: 65, end: 544 },
    ]);
    expect(change).toEqual(move('drag', 383.1358490566038, 179.8641509433962));
  });

  it.each([
    [102, 98, 100, 100], [119, 123, 120, 120], [144, 136, 140, 140],
  ])('aligns different-sized cards from (%s, %s)', (x, y, targetX, targetY) => {
    const nodes = index(dragged, card('above', 100, -200, 204), card('left', -200, 100, 164, 121));
    expect(alignDrag([move('drag', x, y)], nodes, 1)?.positions.get('drag')).toEqual({ x: targetX, y: targetY });
  });

  it('uses six screen pixels at every zoom and ignores keyboard movement, resize and release', () => {
    const nodes = index(dragged, card('a', 100, 200));
    for (const zoom of [0.25, 1, 2]) {
      const x = 100 + 6 / zoom;
      expect(alignDrag([move('drag', x, 500)], nodes, zoom)?.positions.get('drag')).toEqual({ x: 100, y: 500 });
      expect(alignDrag([move('drag', x + 1, 500)], nodes, zoom)).toBeUndefined();
    }
    for (const dragging of [false, undefined]) {
      expect(alignDrag([{ type: 'position', id: 'drag', position: { x: 101, y: 500 }, dragging }], nodes, 1)).toBeUndefined();
    }
  });

  it('uses only siblings, keeps layer positions relative and draws guides in absolute coordinates', () => {
    const nodes = index(
      card('dc', 500, 300), card('layer', 60, 80, 800, 400, 'dc'),
      card('drag', 30, 60, 164, 81, 'layer'), card('peer', 300, 60, 164, 81, 'layer'),
      card('other', 303, 202, 164, 81, 'dc'),
    );
    const snap = alignDrag([move('drag', 303, 202)], nodes, 1)!;
    expect(snap.positions.get('drag')).toEqual({ x: 300, y: 202 });
    expect(snap.guides).toEqual([{ axis: 'x', at: 942, start: 440, end: 663 }]);
    expect(alignDrag([move('drag', 303, 202), move('other', 303, 202)], nodes, 1)).toBeUndefined();
  });

  it('moves a selection by a common offset without snapping members to each other', () => {
    const changes = [move('a', 103, 500), move('b', 339, 500)];
    const nodes = index(card('a', 104, 501), card('b', 340, 501));
    expect(alignDrag(changes, nodes, 1)).toBeUndefined();
    nodes.set('peer', card('peer', 218, 50));
    const snap = alignDrag(changes, nodes, 1)!;
    expect(snap.positions.get('a')).toEqual({ x: 100, y: 500 });
    expect(snap.positions.get('b')).toEqual({ x: 336, y: 500 });
  });
});
