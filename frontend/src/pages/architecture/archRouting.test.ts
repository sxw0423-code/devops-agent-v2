import { Position } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import type { ArchGraphEdge, ArchGraphNode } from '@/api/types';
import { buildArchSvgString, resolveNodeBoxMap } from './archMeta';
import { computeArchEdgePath, computePortOffsets, planGraphEdges, routeGraphEdges, segIntersectsRect } from './archRouting';

describe('archRouting corridor separation & crossing avoidance', () => {
  it('separates fan-in horizontal trunks and eliminates crossing before target port', () => {
    const boxMap = new Map([
      ['s-far', { x: 0, y: 0, w: 168, h: 78 }],
      ['s-near', { x: 180, y: 0, w: 168, h: 78 }],
      ['target', { x: 360, y: 240, w: 168, h: 78 }],
    ]);
    const edges = [
      { id: 'e-far', source: 's-far', target: 'target', sourceHandle: 'bottom', targetHandle: 'top' },
      { id: 'e-near', source: 's-near', target: 'target', sourceHandle: 'bottom', targetHandle: 'top' },
    ];
    const offsets = computePortOffsets(edges, boxMap);
    const oFar = offsets.get('e-far')!;
    const oNear = offsets.get('e-near')!;

    // Target port ordering: left source gets left port, closer source gets right port
    expect(oFar.tdx).toBeLessThan(oNear.tdx);
    // Horizontal trunks must not overlap
    expect(Math.abs(oFar.laneOffset - oNear.laneOffset)).toBeGreaterThanOrEqual(8);
    // e-near goes further right into target's right port, so it must sit ABOVE e-far (smaller midY)
    // to avoid crossing e-far's vertical drop leg into target's left port.
    expect(oNear.laneOffset).toBeLessThan(oFar.laneOffset);
  });

  it('orders fan-out lanes to avoid crossing when all targets lie to one side', () => {
    const boxMap = new Map([
      ['src', { x: 0, y: 0, w: 168, h: 78 }],
      ['t1', { x: 200, y: 240, w: 168, h: 78 }],
      ['t2', { x: 420, y: 240, w: 168, h: 78 }],
    ]);
    const edges = [
      { id: 'e1', source: 'src', target: 't1', sourceHandle: 'bottom', targetHandle: 'top' },
      { id: 'e2', source: 'src', target: 't2', sourceHandle: 'bottom', targetHandle: 'top' },
    ];
    const offsets = computePortOffsets(edges, boxMap);
    const o1 = offsets.get('e1')!;
    const o2 = offsets.get('e2')!;

    expect(o1.sdx).toBeLessThan(o2.sdx);
    // e2 leaves from src's right port and goes further right; it must run ABOVE e1
    // so e1's horizontal segment does not cross e2's downward exit leg.
    expect(o2.laneOffset).toBeLessThan(o1.laneOffset);
  });

  it('separates overlapping trunks between distinct source/target pairs in the same corridor', () => {
    const boxMap = new Map([
      ['s1', { x: 0, y: 0, w: 168, h: 78 }],
      ['s2', { x: 180, y: 0, w: 168, h: 78 }],
      ['t1', { x: 220, y: 240, w: 168, h: 78 }],
      ['t2', { x: 360, y: 240, w: 168, h: 78 }],
    ]);
    const edges = [
      { id: 'e1', source: 's1', target: 't1', sourceHandle: 'bottom', targetHandle: 'top' },
      { id: 'e2', source: 's2', target: 't2', sourceHandle: 'bottom', targetHandle: 'top' },
    ];
    const offsets = computePortOffsets(edges, boxMap);
    const o1 = offsets.get('e1')!;
    const o2 = offsets.get('e2')!;

    expect(Math.abs(o1.laneOffset - o2.laneOffset)).toBeGreaterThanOrEqual(8);
    // e2 runs above e1 so s2's drop leg doesn't cross e1 and t1's drop leg doesn't cross e2
    expect(o2.laneOffset).toBeLessThan(o1.laneOffset);
  });

  it('keeps clean 2-segment L-shape for mixed orthogonal handles without manual bend', () => {
    const res = computeArchEdgePath({
      sourceId: 's',
      targetId: 't',
      sourceX: 100,
      sourceY: 80,
      targetX: 280,
      targetY: 200,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Left,
      obstacles: [],
      routingMode: 'orthogonal',
      laneOffset: 12,
    });
    const qCount = (res.path.match(/ Q /g) || []).length;
    expect(qCount).toBe(1);
  });
});

describe('separation after routing', () => {
  const node = (id: string, x: number, y: number) => ({
    id, type: 'service' as const, position: { x, y }, width: 164, height: 80, data: {},
  });

  it.each(['orthogonal', 'bezier'] as const)('splits shared detours in %s mode and exports the same routes', mode => {
    const nodes = [node('a', 0, 0), node('blocker', 0, 200), node('b', 0, 420)];
    const boxes = resolveNodeBoxMap(nodes);
    const edges = ['first', 'second', 'third'].map(id => ({ id, source: 'a', target: 'b' }));
    const paths = routeGraphEdges(edges, boxes, mode);
    expect(paths).toEqual(routeGraphEdges([...edges].reverse(), boxes, mode));
    const svg = buildArchSvgString(nodes, edges, 'Detour', mode);
    const lanes = [];
    for (const { avoided, points, path } of paths.values()) {
      expect(avoided).toBe(true);
      expect(svg).toContain(`d="${path}"`);
      const pts = points!;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        expect(segIntersectsRect(a, b, boxes.get('blocker')!, 12)).toBe(false);
        if (a.x === b.x && Math.min(a.y, b.y) < 240 && Math.max(a.y, b.y) > 240) lanes.push(a.x);
      }
    }
    expect(lanes).toHaveLength(3);
    lanes.sort((a, b) => a - b);
    expect(Math.min(lanes[1] - lanes[0], lanes[2] - lanes[1])).toBeGreaterThanOrEqual(8);
  });

  it('keeps a manual bend fixed and uses the separated lane when dragging the other edge', () => {
    const boxes = resolveNodeBoxMap([node('a', 0, 0), node('b', 600, 400), node('c', 200, 0), node('d', 800, 400)]);
    const edges = [
      { id: 'manual', source: 'a', target: 'b', data: { bendOffset: -7 } },
      { id: 'auto', source: 'c', target: 'd' },
    ];
    const paths = routeGraphEdges(edges, boxes, 'orthogonal');
    const fixed = paths.get('manual')!, auto = paths.get('auto')!;
    expect(fixed.labelY).toBe(233);
    expect(Math.abs(auto.labelY - fixed.labelY)).toBeGreaterThanOrEqual(8);
    expect(auto.draggableSegment?.midY).toBe(240 + auto.laneOffset);
    expect(edges[1].data).toBeUndefined();
  });

  it('separates opposing elbows along their original target faces', () => {
    const boxes = resolveNodeBoxMap([node('a', 150, 0), node('b', 450, 0), node('left', 0, 300), node('right', 720, 300)]);
    const paths = routeGraphEdges([
      { id: 'a', source: 'a', target: 'right', targetHandle: 'left' },
      { id: 'b', source: 'b', target: 'left', targetHandle: 'right' },
    ], boxes, 'orthogonal');
    const endA = paths.get('a')!.points!.at(-1)!, endB = paths.get('b')!.points!.at(-1)!;
    expect([endA.x, endB.x]).toEqual([720, 164]);
    expect(Math.abs(endA.y - endB.y)).toBeGreaterThanOrEqual(8);
    for (const end of [endA, endB]) expect(Math.abs(end.y - 340)).toBeLessThanOrEqual(12);
  });
});

describe('line jumps', () => {
  const box = (id: string, x: number, y: number): ArchGraphNode => ({
    id, type: 'service', position: { x, y }, width: 160, height: 80, data: { label: id },
  });
  const nodes = [box('west', 0, 200), box('east', 600, 200), box('north', 300, 0), box('south', 300, 400)];
  const horizontal = { id: 'h', source: 'west', target: 'east', sourceHandle: 'right', targetHandle: 'left' };
  const vertical = { id: 'v', source: 'north', target: 'south' };

  it.each(['orthogonal', 'bezier'] as const)('draws one upward bridge in either direction and exports it in %s', mode => {
    const boxes = resolveNodeBoxMap(nodes);
    const edges = [horizontal, vertical];
    const paths = routeGraphEdges(edges, boxes, mode);
    const plan = planGraphEdges(edges, boxes, mode);
    expect(paths).toEqual(routeGraphEdges([...edges].reverse(), boxes, mode));
    expect(paths.get('h')!.path).toContain('L 374 240 A 6 6 0 0 1 386 240 L 600 240');
    expect(paths.get('v')!.path).not.toContain(' A ');
    expect(paths.get('v')!.path).toContain('L 380 231.4 M 380 236.6 L 380 400');
    const svg = buildArchSvgString(nodes, edges, 'Bridge', mode);
    for (const [id, path] of paths) {
      expect(svg).toContain(`d="${path.path}"`);
      expect(path.labelX).toBe(plan.get(id)!.labelX);
      expect(path.labelY).toBe(plan.get(id)!.labelY);
      expect(path.points).toEqual(plan.get(id)!.points);
      expect(path.draggableSegment).toEqual(plan.get(id)!.draggableSegment);
      expect(plan.get(id)!.path).not.toContain(' A ');
    }
    const reversed = routeGraphEdges([
      { id: 'h', source: 'east', target: 'west', sourceHandle: 'left', targetHandle: 'right' },
      { id: 'v', source: 'south', target: 'north', sourceHandle: 'top', targetHandle: 'bottom' },
    ], boxes, mode);
    expect(reversed.get('h')!.path).toContain('L 386 240 A 6 6 0 0 0 374 240');
    expect(reversed.get('v')!.path).toContain('L 380 236.6 M 380 231.4');
  });

  it('keeps cubic tangents on either side of a jump between curved edges', () => {
    const boxes = resolveNodeBoxMap([box('west', 0, 160), box('east', 600, 240), box('north', 280, 0), box('south', 320, 400)]);
    const paths = routeGraphEdges([horizontal, vertical], boxes, 'bezier');
    expect(paths.get('h')!.path).toMatch(/C .* A 6 6 .* C .* 600 280$/);
    expect(paths.get('v')!.path).toMatch(/C .* M .* C .* 400 400$/);
  });

  it('leaves labels and endpoints clear and skips parallel tracks', () => {
    const labelled = [{ ...horizontal, label: 'HTTPS' }, vertical];
    const paths = routeGraphEdges(labelled, resolveNodeBoxMap(nodes), 'orthogonal');
    expect(paths).toEqual(planGraphEdges(labelled, resolveNodeBoxMap(nodes), 'orthogonal'));
    const close = resolveNodeBoxMap([nodes[0], nodes[1], box('north', 85, 0), box('south', 85, 400)]);
    // Pin the vertical line so obstacle routing cannot move it away from the endpoint.
    const pinned = { ...vertical, data: { bendOffset: 30 } };
    expect(routeGraphEdges([horizontal, pinned], close, 'orthogonal').get('h')!.path).not.toContain(' A ');
    const parallel = resolveNodeBoxMap([box('north', 0, 0), box('south', 0, 400), box('a', 220, 0), box('b', 220, 400)]);
    const lines = [vertical, { id: 'ab', source: 'a', target: 'b' }];
    expect(routeGraphEdges(lines, parallel, 'orthogonal')).toEqual(planGraphEdges(lines, parallel, 'orthogonal'));
  });

  it('applies the same arc to every shared segment and cuts the underpass only once', () => {
    const boxes = resolveNodeBoxMap([box('hub', 520, 0), box('a', 0, 520), box('b', 240, 520), box('c', 800, 520),
      box('north', 380, 120), box('south', 380, 720)]);
    const links = ['a', 'b', 'c'].map(target => ({ id: target, source: 'hub', target }));
    const paths = routeGraphEdges([...links, vertical], boxes, 'orthogonal');
    for (const id of ['a', 'b']) {
      expect(paths.get(id)?.bundle?.ids).toEqual(['a', 'b', 'c']);
      expect(paths.get(id)!.path).toContain('L 466 300 A 6 6 0 0 0 454 300');
    }
    expect(paths.get('c')!.path).not.toContain(' A ');
    expect(paths.get('v')!.path.match(/ M /g)).toHaveLength(1);
  });

  it('shrinks adjacent bridges without overlapping or losing the second crossing', () => {
    const narrow = (id: string, x: number, y: number) => ({ ...box(id, x, y), width: 4 });
    const boxes = resolveNodeBoxMap([nodes[0], nodes[1], narrow('north', 378, 0), narrow('south', 378, 400),
      narrow('north2', 386, 0), narrow('south2', 386, 400)]);
    const data = { bendOffset: 20 };
    const edges = [horizontal, { ...vertical, data }, { id: 'v2', source: 'north2', target: 'south2', data }];
    const paths = routeGraphEdges(edges, boxes, 'orthogonal');
    expect(paths.get('h')!.path).toContain('A 3.5 3.5 0 0 1 383.5 240 L 384.5 240 A 3.5 3.5 0 0 1 391.5 240');
    expect(paths).toEqual(routeGraphEdges([...edges].reverse(), boxes, 'orthogonal'));
  });
});

describe('shared trunks', () => {
  const box = (id: string, x: number, y: number, type: ArchGraphNode['type'] = 'service'): ArchGraphNode => ({
    id, type, position: { x, y }, width: 160, height: 80, data: { label: id },
  });
  const nodes = [box('hub', 260, 0), box('a', 0, 200), box('b', 260, 200), box('c', 520, 200)];
  const edges = ['c', 'a', 'b'].map(target => ({ id: target, source: 'hub', target, label: target }));

  it.each(['orthogonal', 'bezier'] as const)('joins all arms exactly at the bundle centre and T junctions in %s', mode => {
    const boxes = resolveNodeBoxMap([...nodes, box('outer', -260, 200)]);
    const paths = routeGraphEdges([...edges, { id: 'outer', source: 'hub', target: 'outer' }], boxes, mode);
    expect(paths.get('a')!.path).toBe('M 340 80 L 340 140 L 80 140 L 80 200');
    expect(paths.get('outer')!.path).toContain(' Q -180 140 ');
    for (const route of paths.values()) {
      expect(route.path).not.toContain(' A ');
      expect(route.haloPath).toBeDefined();
      expect(route.haloPath).not.toContain('340 80');
      expect(route.haloPath).not.toContain(' 140 ');
    }
  });

  it.each(['orthogonal', 'bezier'] as const)('shares the trunk, keeps labels on the branches and exports one badge in %s', mode => {
    const boxes = resolveNodeBoxMap(nodes);
    const routes = routeGraphEdges(edges, boxes, mode);
    expect(routes).toEqual(routeGraphEdges([...edges].reverse(), boxes, mode));
    const bundle = routes.get('a')!.bundle!;
    expect(bundle).toEqual({ ids: ['a', 'b', 'c'], x: 340, y: 140 });
    const svg = buildArchSvgString(nodes, edges, 'Bundle', mode);
    expect(svg.match(/data-arch-bundle=/g)).toHaveLength(1);
    expect(svg).toContain('transform="translate(340,140)"');
    for (const route of routes.values()) {
      expect(route.bundle).toBe(bundle);
      expect(route.points![0]).toEqual({ x: 340, y: 80 });
      expect(route.labelX).toBe(route.points!.at(-1)!.x);
      expect(route.labelY).toBeGreaterThan(bundle.y + 20);
      expect(svg).toContain(`d="${route.path}"`);
    }
    // Expanding only changes the drawn geometry, including on export.
    const separate = routeGraphEdges(edges, boxes, mode, new Set(bundle.ids));
    expect([...separate.values()].every(route => !route.bundle)).toBe(true);
    expect(new Set([...separate.values()].map(r => r.path))).toHaveLength(3);
    const expanded = edges.map(e => ({ ...e, data: { direction: 'oneway', _bundleExpanded: true } }));
    const svg2 = buildArchSvgString(nodes, expanded, 'Expanded', mode);
    expect(svg2).not.toContain('data-arch-bundle');
    for (const route of separate.values()) expect(svg2).toContain(`d="${route.path}"`);
  });

  it('shares a horizontal incoming trunk while leaving a manual bend alone', () => {
    const boxes = resolveNodeBoxMap([box('hub', 400, 130), box('a', 0, 0), box('b', 0, 130), box('c', 0, 260)]);
    const links = edges.map(e => ({
      id: e.id, source: e.target, target: 'hub', sourceHandle: 'right', targetHandle: 'left',
      data: { bendOffset: e.id === 'b' ? 30 : undefined },
    }));
    const paths = routeGraphEdges(links, boxes, 'orthogonal');
    expect(paths.get('a')!.bundle?.ids).toEqual(['a', 'c']);
    expect(paths.get('a')!.points!.at(-1)).toEqual(paths.get('c')!.points!.at(-1));
    expect(paths.get('b')!.bundle).toBeUndefined();
  });

  it.each(['orthogonal', 'bezier'] as const)('branches from a shared side to staggered perpendicular faces in %s', mode => {
    const list = [box('hub', 0, 0), box('a', 300, 180), box('b', 400, 360), box('c', 500, 540)];
    const boxes = resolveNodeBoxMap(list);
    const links = edges.map(e => ({ ...e, sourceHandle: 'bottom', targetHandle: 'left' }));
    const paths = routeGraphEdges(links, boxes, mode);
    expect(paths).toEqual(routeGraphEdges([...links].reverse(), boxes, mode));
    const bundle = paths.get('a')!.bundle!;
    expect(bundle).toEqual({ ids: ['a', 'b', 'c'], x: 80, y: 150 });
    for (const { id } of links) {
      const path = paths.get(id)!, { x, y } = boxes.get(id)!;
      expect(path.bundle).toBe(bundle);
      expect(path.points).toEqual([{ x: 80, y: 80 }, { x: 80, y: y + 40 }, { x, y: y + 40 }]);
      expect([path.labelX, path.labelY]).toEqual([(x + 80) / 2, y + 40]);
    }
    expect(paths.get('c')!.haloPath).toBeDefined();
    const svg = buildArchSvgString(list, links, 'Elbow', mode);
    expect(svg.match(/data-arch-bundle=/g)).toHaveLength(1);
    for (const route of paths.values()) expect(svg).toContain(`d="${route.path}"`);
    const expanded = routeGraphEdges(links, boxes, mode, new Set(bundle.ids));
    expect([...expanded.values()].every(path => !path.bundle)).toBe(true);
  });

  it('merges perpendicular inputs into the same target side without reversing the arrows', () => {
    const boxes = resolveNodeBoxMap([box('hub', 600, 300), box('a', 0, 0), box('b', 260, 0)]);
    const links = ['a', 'b'].map(source => ({
      id: source, source, target: 'hub', sourceHandle: 'bottom', targetHandle: 'left',
    }));
    const paths = routeGraphEdges(links, boxes, 'orthogonal');
    expect(paths.get('a')!.bundle?.ids).toEqual(['a', 'b']);
    for (const [id, path] of paths) {
      const x = boxes.get(id)!.x + 80;
      expect(path.points).toEqual([{ x, y: 80 }, { x, y: 340 }, { x: 600, y: 340 }]);
    }
  });

  it.each(['orthogonal', 'bezier'] as const)('joins three arrivals and seven departures with mixed remote faces in %s', mode => {
    const list = [
      box('gateway', 520, 210), box('partner', 170, 0), box('shop', 520, -44), box('app', 870, 0),
      box('user', -106, 523), box('qual', 104, 459), box('prize', 155, 675), box('asset', 400, 666),
      box('act', 530, 487), box('display', 751, 483), box('game', 965, 483),
    ];
    const boxes = resolveNodeBoxMap(list);
    const incoming = ['partner', 'shop', 'app'].map((source, i) => ({
      id: source, source, target: 'gateway', sourceHandle: ['right', 'bottom', 'left'][i], targetHandle: 'top',
    }));
    const outgoing = ['user', 'qual', 'prize', 'asset', 'act', 'display', 'game'].map(target => ({
      id: target, source: 'gateway', target, sourceHandle: 'bottom', targetHandle: target === 'prize' ? 'right' : 'top',
    }));
    const links = [...incoming, ...outgoing];
    const original = structuredClone(links);
    const routes = routeGraphEdges(links, boxes, mode);
    expect(routes).toEqual(routeGraphEdges([...links].reverse(), boxes, mode));
    expect(links).toEqual(original);
    for (const group of [incoming, outgoing]) {
      const ids = group.map(e => e.id).sort();
      for (const e of group) {
        const route = routes.get(e.id)!;
        expect(route.bundle?.ids).toEqual(ids);
        const points = route.points!;
        if (group === incoming) expect(points.at(-1)).toEqual({ x: 600, y: 210 });
        else expect(points[0]).toEqual({ x: 600, y: 290 });
        for (const b of boxes.values()) {
          if (b.id === e.source || b.id === e.target) continue;
          expect(points.slice(1).some((p, i) => segIntersectsRect(points[i], p, b, 14))).toBe(false);
        }
      }
    }
    // The side approach turns before "act" and reaches the right face of "prize".
    const prize = routes.get('prize')!.points!;
    expect(prize.at(-1)).toEqual({ x: 315, y: 715 });
    expect(prize.at(-2)!.x).toBeGreaterThan(315);
    expect(prize.at(-2)!.y).toBe(715);
    expect(routes.get('partner')!.points![0]).toEqual({ x: 330, y: 40 });
    expect(routes.get('app')!.points![0]).toEqual({ x: 870, y: 40 });
    const expanded = routeGraphEdges(links, boxes, mode, new Set(outgoing.map(e => e.id)));
    expect(outgoing.every(e => !expanded.get(e.id)?.bundle)).toBe(true);
    expect(expanded.get('app')?.bundle?.ids).toHaveLength(3);

    // With the outside calls leaving laterally, only the five bottom exits share a trunk.
    const split = routeGraphEdges(outgoing.map(e => e.id === 'user' ? { ...e, sourceHandle: 'left' }
      : e.id === 'game' ? { ...e, sourceHandle: 'right' } : e), boxes, mode);
    expect(split.get('prize')?.bundle?.ids).toEqual(['act', 'asset', 'display', 'prize', 'qual']);
    expect(split.get('user')?.bundle).toBeUndefined();
    expect(split.get('game')?.bundle).toBeUndefined();
  });

  it('shares one horizontal input across mixed source faces and keeps labels on their final legs', () => {
    const list = [box('hub', 600, 300), box('a', 0, 0), box('b', 0, 300), box('c', 0, 600)];
    const links = ['a', 'b', 'c'].map((source, i) => ({
      id: source, source, target: 'hub', sourceHandle: ['bottom', 'right', 'top'][i], targetHandle: 'left', label: 'API',
    }));
    const paths = routeGraphEdges(links, resolveNodeBoxMap(list), 'orthogonal');
    for (const { id } of links) {
      const { bundle, points, labelX, labelY } = paths.get(id)!;
      expect(bundle?.ids).toEqual(['a', 'b', 'c']);
      expect(points!.at(-1)).toEqual({ x: 600, y: 340 });
      // A straight middle branch has no bend at the junction after simplification.
      const turn = id === 'b' ? bundle! : points![1];
      expect(labelX).toBe((points![0].x + turn.x) / 2);
      expect(labelY).toBe((points![0].y + turn.y) / 2);
    }
  });

  it('joins opposite elbows on one row and supports clear U-turns without mixing hub faces', () => {
    const list = [box('hub', 300, 0), box('a', 0, 250), box('b', 600, 250), box('c', 950, 250)];
    const boxes = resolveNodeBoxMap(list);
    const links = ['a', 'b', 'c'].map((target, i) => ({
      id: target, source: 'hub', target, sourceHandle: i === 2 ? 'right' : 'bottom', targetHandle: i === 0 ? 'right' : 'left',
    }));
    const elbows = routeGraphEdges(links, boxes, 'orthogonal');
    expect(elbows.get('a')!.bundle?.ids).toEqual(['a', 'b']);
    expect(elbows.get('c')!.bundle).toBeUndefined();
    const returns = routeGraphEdges(links.slice(0, 2).map(e => ({ ...e, targetHandle: 'bottom' })), boxes, 'orthogonal');
    expect(returns.get('a')!.bundle?.ids).toEqual(['a', 'b']);
    for (const path of returns.values()) expect(path.points!.at(-2)!.y).toBeGreaterThan(path.points!.at(-1)!.y);
  });

  it('keeps duplicate connections separate without blocking the other exits', () => {
    const links = [...edges, { ...edges[0], id: 'another-c' }];
    const paths = routeGraphEdges(links, resolveNodeBoxMap(nodes), 'orthogonal');
    expect(paths.get('a')?.bundle?.ids).toEqual(['a', 'b']);
    expect(paths.get('c')?.bundle).toBeUndefined();
    expect(paths.get('another-c')?.bundle).toBeUndefined();
  });

  it('leaves obstructed, backwards, parallel or manual elbows independent', () => {
    const list = [box('hub', 0, 0), box('a', 300, 180), box('b', 400, 360)];
    const links = ['a', 'b'].map(target => ({
      id: target, source: 'hub', target, sourceHandle: 'bottom', targetHandle: 'left',
    }));
    const boxes = resolveNodeBoxMap(list);
    const blocked = resolveNodeBoxMap([...list, box('wall', 160, 330)]);
    const b = links[1];
    const independent = (paths: ReturnType<typeof routeGraphEdges>) =>
      expect([...paths.values()].every(p => !p.bundle)).toBe(true);
    independent(routeGraphEdges(links, blocked, 'orthogonal'));
    independent(routeGraphEdges(links.map(e => ({ ...e, targetHandle: 'right' })), boxes, 'orthogonal'));
    independent(routeGraphEdges([...links, { ...b, id: 'duplicate' }], boxes, 'orthogonal'));
    independent(routeGraphEdges([links[0], { ...b, data: { bendOffset: 24 } }], boxes, 'orthogonal'));
  });

  it('does not mix endpoints, flow directions, link styles or port semantics', () => {
    const boxes = resolveNodeBoxMap(nodes);
    const base = edges.find(e => e.id === 'a')!;
    const other = edges.find(e => e.id === 'c')!;
    for (const data of [
      { direction: 'bidirectional' }, { lineStyle: 'dashed' as const }, { order: 2 }, { strokeWidth: 3 },
      { opacity: 0.6 }, { protocol: 'TCP' }, { port: '5432' }, { linkScope: 'cross_center' as const },
    ]) {
      expect(routeGraphEdges([base, { ...other, data }], boxes, 'orthogonal').get('a')!.bundle).toBeUndefined();
    }
    const traffic: ArchGraphEdge = { ...base, data: { linkScope: 'cross_center', crossCenterKind: 'traffic' } };
    const secondary = { ...other, data: { linkScope: 'cross_center' as const, crossCenterKind: 'failover' as const } };
    expect(routeGraphEdges([traffic, secondary], boxes, 'orthogonal').get('a')!.bundle).toBeUndefined();
    boxes.get('c')!.type = 'external';
    expect(routeGraphEdges([base, other], boxes, 'orthogonal').get('a')!.bundle).toBeUndefined();
  });

  it('keeps intersecting fans separate and never routes a shared trunk through a node', () => {
    const boxes = resolveNodeBoxMap([box('a', 0, 0), box('b', 300, 0), box('c', 600, 200), box('d', 900, 200)]);
    const links = ['a', 'b'].flatMap(source => ['c', 'd'].map(target => ({ id: source + target, source, target })));
    const paths = routeGraphEdges(links, boxes, 'orthogonal');
    const bundles = [...new Set([...paths.values()].map(p => p.bundle))];
    expect(bundles).toHaveLength(2);
    expect(bundles[0]?.y).not.toEqual(bundles[1]?.y);
    for (const b of bundles) {
      const [x, y] = b!.ids;
      expect(x[0] === y[0] || x[1] === y[1]).toBe(true);
    }
    const blocked = resolveNodeBoxMap([...nodes, box('wall', 260, 98)]);
    const routes = routeGraphEdges(edges.slice(0, 2), blocked, 'orthogonal');
    expect([...routes.values()].every(p => !p.bundle)).toBe(true);
  });

  it('retains hidden member count when exporting a collapsed layer', () => {
    const layer = box('layer', 0, 0, 'middleware_layer');
    layer.data = { _collapsed: true, _childCount: 7 };
    expect(buildArchSvgString([layer], [], 'Overview')).toContain('>7 节点</text>');
  });
});
