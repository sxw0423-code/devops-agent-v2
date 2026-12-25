import { Position } from '@xyflow/react';
import type { ArchGraphEdge, ArchGraphNode, ArchRoutingMode } from '@/api/types';
import { measureSvgTextWidth, resolveNodeBoxMap } from './archMeta';
import {
  buildSimpleOrthogonalPolyline,
  bundleSignature,
  computeArchEdgePath,
  computePortOffsets,
  filterBlockingObstacles,
  minBundleGap,
  parseCubicBezier,
  pickLabelPoint,
  planBundles,
  planGraphEdges,
  resolveSideAnchor,
  segIntersectsRect,
  type GraphEdgePath,
  type ObstacleRect,
  type PortOffsetInfo,
} from './archRouting';

type Point = { x: number; y: number };
type Route = { points: Point[]; blocked: boolean; minX: number; minY: number; maxX: number; maxY: number; cost: number; label?: Point & { width: number }; bundle?: GraphEdgePath['bundle'] };

// Score the direct path, before expensive A* detours. A blocked path costs more
// than an extra turn, so the final renderer has fewer obstacles to route around.
function directPath(
  edge: ArchGraphEdge, source: ObstacleRect, target: ObstacleRect, mode: ArchRoutingMode, offset?: PortOffsetInfo,
): Point[] {
  const from = (edge.sourceHandle || Position.Bottom) as Position;
  const to = (edge.targetHandle || Position.Top) as Position;
  const start = resolveSideAnchor(source, from);
  const end = resolveSideAnchor(target, to);
  if (offset) {
    start.x += offset.sdx;
    start.y += offset.sdy;
    end.x += offset.tdx;
    end.y += offset.tdy;
  }
  if (mode === 'orthogonal') {
    const bend = edge.data?.bendOffset ?? 0;
    const manual = Number.isFinite(bend) && Math.abs(bend) >= 2;
    return buildSimpleOrthogonalPolyline(
      start.x, start.y, end.x, end.y, from, to, manual ? bend : offset?.laneOffset ?? 0, !manual,
    );
  }

  const { path } = computeArchEdgePath({
    sourceId: source.id, targetId: target.id, sourcePosition: from, targetPosition: to,
    sourceX: start.x, sourceY: start.y, targetX: end.x, targetY: end.y, obstacles: [], routingMode: mode,
  });
  return sampleBezier(path) ?? [start, end];
}

function sampleBezier(path: string) {
  const cubic = parseCubicBezier(path);
  if (!cubic) return;
  const [a, b, c, d] = cubic;
  if (cubic.every((p) => p.x === a.x) || cubic.every((p) => p.y === a.y)) return [a, d];
  const points = [a];
  for (let i = 1; i < 8; i++) {
    const t = i / 8;
    const u = 1 - t;
    points.push({
      x: u ** 3 * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t ** 3 * d.x,
      y: u ** 3 * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t ** 3 * d.y,
    });
  }
  points.push(d);
  return points;
}

function measureRoute(
  edge: ArchGraphEdge, source: ObstacleRect, target: ObstacleRect, mode: ArchRoutingMode,
  obstacles: ObstacleRect[], offset?: PortOffsetInfo, rendered?: GraphEdgePath,
): Route {
  const points = rendered?.points ?? (rendered && sampleBezier(rendered.path)) ?? directPath(edge, source, target, mode, offset);
  let minX = points[0].x, maxX = minX, minY = points[0].y, maxY = minY;
  let cost = mode === 'orthogonal' || rendered?.points ? Math.max(0, points.length - 2) * 0.6 : 0;
  // A normal orthogonal dogleg needs two turns. Repeated turns on a
  // bypass make the destination harder to follow through a busy corridor.
  if (rendered?.points) cost += Math.max(0, points.length - 4) * 3;
  // A clean detour still occupies an extra corridor; prefer the direct
  // alternative when it costs less than half a crossing.
  if (rendered?.avoided) cost += 3;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x);
    maxY = Math.max(maxY, b.y);
    cost += Math.hypot(b.x - a.x, b.y - a.y) / 100;
    // A backwards-facing handle can route through its own node, which the
    // normal obstacle filter deliberately excludes.
    if (segIntersectsRect(a, b, source, -1) || segIntersectsRect(a, b, target, -1)) cost += 32;
  }
  let blocked = false;
  for (const r of obstacles) {
    if (r.x > maxX + 12 || r.y > maxY + 12 || r.x + r.w < minX - 12 || r.y + r.h < minY - 12) continue;
    for (let i = 1; i < points.length; i++) {
      if (segIntersectsRect(points[i - 1], points[i], r, rendered ? 0 : 12)) {
        blocked = true;
        cost += rendered ? 1000 : 24;
        break;
      }
    }
  }
  const route: Route = { points, blocked, minX, minY, maxX, maxY, cost, bundle: rendered?.bundle };
  const label = edge.label?.trim();
  if (label) {
    const center = rendered ? { x: rendered.labelX, y: rendered.labelY }
      : mode === 'bezier' && points.length === 9 ? points[4] : pickLabelPoint(points);
    const width = Math.min(96, measureSvgTextWidth(label, 10)) + 18;
    route.label = { ...center, width };
    const left = { x: center.x - width / 2, y: center.y };
    const right = { x: center.x + width / 2, y: center.y };
    if ([source, target, ...obstacles].some(r => segIntersectsRect(left, right, r, 10))) route.cost += 12;
  }
  return route;
}

function conflictCost(a: Route, b: Route, onCrossing?: (x: number, y: number) => void): number {
  if (a.label && b.label && Math.abs(a.label.y - b.label.y) < 22 &&
    Math.abs(a.label.x - b.label.x) < (a.label.width + b.label.width) / 2) return 14;
  // A common trunk is intentional. Labels still compete for the same space.
  if (a.bundle && a.bundle === b.bundle) return 0;
  if (a.maxX + 6 < b.minX || b.maxX + 6 < a.minX || a.maxY + 6 < b.minY || b.maxY + 6 < a.minY) return 0;
  let crossed = false;
  for (let i = 1; i < a.points.length; i++) {
    const p = a.points[i - 1], q = a.points[i];
    const dx = q.x - p.x, dy = q.y - p.y;
    for (let j = 1; j < b.points.length; j++) {
      const r = b.points[j - 1], s = b.points[j];
      const ex = s.x - r.x, ey = s.y - r.y;
      const det = dx * ey - dy * ex;
      const rx = r.x - p.x, ry = r.y - p.y;
      if (det !== 0) {
        // Half-open intervals also catch a crossing exactly at a curve sample.
        const t = (rx * ey - ry * ex) / det;
        const u = (rx * dy - ry * dx) / det;
        if (t > 0 && t <= 1 && u > 0 && u <= 1) {
          crossed = true;
          if (t < 1 && u < 1) onCrossing?.(p.x + dx * t, p.y + dy * t);
        }
      } else {
        const axis = dy === 0 && ey === 0 && Math.abs(ry) < 6 ? 'x'
          : dx === 0 && ex === 0 && Math.abs(rx) < 6 ? 'y' : null;
        if (!axis) continue;
        const overlap = Math.min(Math.max(p[axis], q[axis]), Math.max(r[axis], s[axis]))
          - Math.max(Math.min(p[axis], q[axis]), Math.min(r[axis], s[axis]));
        if (overlap > 24) {
          // Once the router has separated lanes, two unrelated lines on
          // exactly the same track can look like a non-existent junction.
          const coincident = onCrossing && (axis === 'x' ? ry === 0 : rx === 0);
          return 10 + overlap / (coincident ? 6 : 100);
        }
      }
    }
  }
  return crossed ? 6 : 0;
}

// Look at overlapping two-card windows, anchored to the drawing rather than
// the screen. A crossing of two bundled trunks is one visual intersection.
function crossingDensity(routes: Route[]) {
  const left = Math.min(...routes.map(r => r.minX));
  const top = Math.min(...routes.map(r => r.minY));
  const points = new Set<string>();
  const windows = new Map<string, number>();
  let peak = 0;
  function record(x: number, y: number) {
    const key = Math.round(x) + ',' + Math.round(y);
    if (points.has(key)) return;
    points.add(key);
    const col = Math.floor((x - left) / 164), row = Math.floor((y - top) / 80);
    for (const i of [col - 1, col]) for (const j of [row - 1, row]) {
      const cell = i + ',' + j;
      const count = (windows.get(cell) ?? 0) + 1;
      windows.set(cell, count);
      peak = Math.max(peak, count);
    }
  }
  return { record, cost: () => points.size * 3 + Math.max(0, peak - 2) ** 2 };
}

// Rendered routes retain individual IDs for editing. Bill each interval of
// their shared trunk only once, including partially overlapping branches.
function sharedLength(paths: Map<string, GraphEdgePath>) {
  const spans = new Map<string, [number, number][]>();
  for (const { bundle, points } of paths.values()) {
    if (!bundle || !points) continue;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const axis = a.x === b.x ? 'x' : 'y';
      const along = axis === 'x' ? 'y' : 'x';
      const key = JSON.stringify([bundle.ids[0], axis, a[axis]]);
      const line = spans.get(key) ?? [];
      line.push([Math.min(a[along], b[along]), Math.max(a[along], b[along])]);
      spans.set(key, line);
    }
  }
  let saved = 0;
  for (const line of spans.values()) {
    let right = -Infinity;
    for (const [a, b] of line.sort((x, y) => x[0] - y[0])) {
      saved += Math.max(0, Math.min(right, b) - a);
      right = Math.max(right, b);
    }
  }
  return saved;
}

/** Total cost, lower is better. 100 px = 1, bend = 0.6, crossing = 6,
 * extra source/target port = 6/12, long overlap >= 10, blocked direct path = 24,
 * backtracking through an endpoint = 32. */
export function scoreLayoutEdges(
  boxes: Map<string, ObstacleRect>, edges: ArchGraphEdge[], routingMode: ArchRoutingMode, rendered = false,
): number {
  const obstacles = [...boxes.values()];
  const paths = rendered ? planGraphEdges(edges, boxes, routingMode) : undefined;
  const offsets = paths ? undefined : computePortOffsets(edges, boxes);
  const routes: Route[] = [];
  const ports = new Map<string, Set<string>>();
  function extraPort(endpoint: string, id: string) {
    const seen = ports.get(endpoint) ?? new Set<string>();
    const extra = seen.size > 0 && !seen.has(id);
    seen.add(id);
    ports.set(endpoint, seen);
    return extra;
  }
  let total = 0;
  for (const e of edges) {
    const a = boxes.get(e.source), b = boxes.get(e.target);
    if (!a || !b || a === b) continue;
    const blocking = filterBlockingObstacles(obstacles, a.id, b.id, boxes);
    const route = measureRoute(e, a, b, routingMode, blocking, offsets?.get(e.id), paths?.get(e.id));
    // A junction counts as one arrival even though its member edges retain
    // independent IDs. Only reward joins that survived actual obstacle routing.
    if (paths) {
      const key = route.bundle?.ids[0] ?? e.id;
      if (extraPort('in:' + e.target, key)) total += 12;
      if (extraPort('out:' + e.source, key)) total += 6;
    }
    total += route.cost;
    routes.push(route);
  }
  const density = rendered ? crossingDensity(routes) : undefined;
  for (let i = 0; i < routes.length; i++) {
    for (let j = 0; j < i; j++) total += conflictCost(routes[i], routes[j], density?.record);
  }
  total += density?.cost() ?? 0;
  return total - (paths ? sharedLength(paths) / 100 : 0);
}

// A staggered group can use one entrance or exit without sharing a row.
// Offer both directions together so a gateway can have a trunk on each side.
export function alignBundlePorts(boxes: Map<string, ObstacleRect>, edges: ArchGraphEdge[], mode: ArchRoutingMode) {
  type Hub = 'source' | 'target';
  type Fan = { hub: Hub; members: number[]; sourceHandle: string; targetHandle: string; spread: number };
  const fans = new Map<string, Fan>();
  edges.forEach((edge, i) => {
    const a = boxes.get(edge.source), b = boxes.get(edge.target);
    if (!a || !b || a === b) return;
    const signature = bundleSignature(edge, boxes);
    if (!signature) return;
    function offer(sourceHandle: string, targetHandle: string, offset: number) {
      for (const hub of ['target', 'source'] as const) {
        const key = JSON.stringify([hub, edge[hub], sourceHandle, targetHandle, signature]);
        const fan = fans.get(key) ?? { hub, members: [], sourceHandle, targetHandle, spread: 0 };
        fan.members.push(i);
        fan.spread += Math.abs(offset);
        fans.set(key, fan);
      }
    }
    const dx = a.x + a.w / 2 - b.x - b.w / 2, dy = a.y + a.h / 2 - b.y - b.h / 2;
    if (a.y + a.h + minBundleGap <= b.y) offer('bottom', 'top', dx);
    if (b.y + b.h + minBundleGap <= a.y) offer('top', 'bottom', dx);
    if (a.x + a.w + minBundleGap <= b.x) offer('right', 'left', dy);
    if (b.x + b.w + minBundleGap <= a.x) offer('left', 'right', dy);
  });
  const aligned = edges.slice();
  const assigned = new Map<number, Hub>();
  const groups = [...fans.values()].filter(f => f.members.length > 1);
  groups.sort((a, b) => b.members.length - a.members.length || b.hub.localeCompare(a.hub) ||
    a.spread - b.spread || a.targetHandle.localeCompare(b.targetHandle));
  for (const { hub, members, sourceHandle, targetHandle } of groups) {
    const free = members.filter(i => !assigned.has(i));
    const opposite = hub === 'source' ? 'target' : 'source';
    if (free.length < 2 || new Set(free.map(i => edges[i][opposite])).size !== free.length) continue;
    for (const i of free) {
      assigned.set(i, hub);
      const edge = edges[i];
      if ((edge.sourceHandle || 'bottom') !== sourceHandle || (edge.targetHandle || 'top') !== targetHandle) {
        aligned[i] = { ...edge, sourceHandle, targetHandle };
      }
    }
  }
  if (aligned.every((edge, i) => edge === edges[i])) return edges;
  // Keep the original bypass if a branch is obstructed or the other end
  // wins a competing trunk. Only change handles for a verified join.
  const { paths } = planBundles(aligned, boxes, mode);
  const byId = new Map(edges.map(e => [e.id, e]));
  return aligned.map((edge, i) => {
    if (edge === edges[i]) return edge;
    const hub = assigned.get(i)!;
    const bundle = paths.get(edge.id)?.bundle;
    return bundle && byId.get(bundle.ids[0])![hub] === byId.get(bundle.ids[1])![hub] ? edge : edges[i];
  });
}

function candidatePorts(a: ObstacleRect, b: ObstacleRect, mode: ArchRoutingMode) {
  const dx = b.x + b.w / 2 - a.x - a.w / 2;
  const dy = b.y + b.h / 2 - a.y - a.h / 2;
  const [sx, tx] = dx > 0 ? [Position.Right, Position.Left] : [Position.Left, Position.Right];
  const [sy, ty] = dy > 0 ? [Position.Bottom, Position.Top] : [Position.Top, Position.Bottom];
  const pairs: [Position, Position][] = [];
  if (Math.abs(dy) >= (a.h + b.h) / 2) pairs.push([sy, ty]);
  if (Math.abs(dx) >= (a.w + b.w) / 2) pairs.push([sx, tx]);
  if (Math.abs(dx) >= a.w / 2 + 26 && Math.abs(dy) >= b.h / 2 + 26) pairs.push([sx, ty]);
  if (Math.abs(dx) >= b.w / 2 + 26 && Math.abs(dy) >= a.h / 2 + 26) pairs.push([sy, tx]);
  // Two handles on the same side give a U-shaped bypass for blocked rows/columns.
  if (mode === 'orthogonal') {
    if (Math.abs(dx) >= (a.w + b.w) / 2) pairs.push([sy, sy], [ty, ty]);
    if (Math.abs(dy) >= (a.h + b.h) / 2) pairs.push([sx, sx], [tx, tx]);
  }
  return pairs;
}

function routeCandidates(boxes: Map<string, ObstacleRect>, edges: ArchGraphEdge[], routingMode: ArchRoutingMode) {
  const obstacles = [...boxes.values()];
  const result = edges.slice();
  const aligned = edges.slice();
  const fixed: { edge: ArchGraphEdge; route: Route }[] = [];
  const order = edges.flatMap((edge, index) => {
    const a = boxes.get(edge.source), b = boxes.get(edge.target);
    if (!a || !b || a === b) return [];
    return [{ edge, index, a, b, distance: Math.hypot(b.x - a.x, b.y - a.y) }];
  });
  // Reserve the short, less flexible routes first, independent of insertion order.
  order.sort((a, b) => a.distance - b.distance || a.edge.id.localeCompare(b.edge.id));
  for (const { edge, index, a, b } of order) {
    // A whole row of callers often reads better with a common approach than
    // with individually short elbows all competing for the same side port.
    const hasPeers = (axis: 'x' | 'y') => order.some((other) =>
      (other.a === a && other.b !== b && Math.abs(other.b[axis] - b[axis]) < 16) ||
      (other.b === b && other.a !== a && Math.abs(other.a[axis] - a[axis]) < 16));
    const row = hasPeers('y'), column = hasPeers('x');
    let fanRoute: ArchGraphEdge | undefined;
    const blocking = filterBlockingObstacles(obstacles, a.id, b.id, boxes);
    const evaluate = (candidate: ArchGraphEdge) => {
      const route = measureRoute(candidate, a, b, routingMode, blocking);
      for (const other of fixed) {
        // Shared handles are spread by computePortOffsets after all choices are known.
        if (other.edge.source === a.id || other.edge.target === a.id || other.edge.source === b.id || other.edge.target === b.id) continue;
        route.cost += conflictCost(route, other.route);
      }
      return route;
    };
    const original = evaluate(edge);
    let best = original;
    for (const [sourceHandle, targetHandle] of candidatePorts(a, b, routingMode)) {
      const same = sourceHandle === (edge.sourceHandle || Position.Bottom) && targetHandle === (edge.targetHandle || Position.Top);
      const vertical = sourceHandle === Position.Top || sourceHandle === Position.Bottom;
      const opposite = sourceHandle !== targetHandle && vertical === (targetHandle === Position.Top || targetHandle === Position.Bottom);
      const align = opposite && row !== column && vertical === row;
      if (same && (!edge.data?.bendOffset || routingMode === 'bezier')) {
        if (align && !original.blocked) fanRoute = edge;
        continue;
      }
      const candidate = same ? { ...edge } : { ...edge, sourceHandle, targetHandle };
      if (candidate.data?.bendOffset !== undefined) {
        candidate.data = { ...candidate.data };
        delete candidate.data.bendOffset;
      }
      const route = evaluate(candidate);
      // Do not force a long bypass into the lane reserved for adjacent siblings.
      if (align && !route.blocked) fanRoute = same && route.cost + 0.2 >= original.cost ? edge : candidate;
      if (route.cost < best.cost && route.cost + 0.2 < original.cost) {
        result[index] = candidate;
        best = route;
      }
    }
    aligned[index] = fanRoute ?? result[index];
    fixed.push({ edge: result[index], route: best });
  }

  return { result, aligned };
}

export function optimizeLayoutEdges(
  nodes: ArchGraphNode[], edges: ArchGraphEdge[], routingMode: ArchRoutingMode,
) {
  const boxes = resolveNodeBoxMap(nodes);
  let best = edges;
  let alignedPorts = edges;
  let cost = scoreLayoutEdges(boxes, edges, routingMode);
  // Verify with actual port spreading and corridor lanes. If grouped ports
  // win, revisit individual elbows once with those new routes in place.
  for (let pass = 0; pass < 2; pass++) {
    const { result, aligned } = routeCandidates(boxes, best, routingMode);
    alignedPorts = aligned;
    for (const candidate of [result, aligned]) {
      if (candidate.every((e, i) => e === best[i])) continue;
      if (candidate === aligned && aligned.every((e, i) => e === result[i])) continue;
      const score = scoreLayoutEdges(boxes, candidate, routingMode);
      if (score + 0.2 < cost) {
        cost = score;
        best = candidate;
      }
    }
    if (best !== aligned) break;
  }
  return { edges: best, alignedPorts, cost };
}

// A shortcut across several tiers may run alongside a trunk that did not
// exist during port selection. Recheck one arm at a time on the final drawing.
export function refineLongRoutes(nodes: ArchGraphNode[], edges: ArchGraphEdge[], mode: ArchRoutingMode) {
  const boxes = resolveNodeBoxMap(nodes);
  const inputs = new Map<string, number>();
  for (const e of edges) inputs.set(e.target, (inputs.get(e.target) ?? 0) + 1);
  const shortcuts = edges.flatMap((edge, i) => {
    const a = boxes.get(edge.source), b = boxes.get(edge.target);
    if (!a || !b || b.type !== 'service' || inputs.get(b.id)! < 2 || edge.data?.bendOffset != null) return [];
    if (b.y - a.y - a.h < 2 * minBundleGap + b.h) return [];
    return [{ i, y: b.y, x: b.x, side: a.x + a.w / 2 < b.x + b.w / 2 ? 'left' : 'right' }];
  });
  if (!shortcuts.length) return edges;
  shortcuts.sort((a, b) => a.y - b.y || a.x - b.x || edges[a.i].id.localeCompare(edges[b.i].id));
  // A full route score compares pairs of edges. Limit the number of trials
  // by that cost, and revisit earlier decisions only if a trunk changed.
  let budget = Math.min(72, Math.floor(180_000 / edges.length ** 2));
  if (!budget) return edges;
  let cost = scoreLayoutEdges(boxes, edges, mode, true);
  let best = edges;
  for (let pass = 0; pass < 2; pass++) {
    const start = best;
    for (const { i, side } of shortcuts) {
      for (const [sourceHandle, targetHandle] of [['bottom', 'top'], ['bottom', side], [side, side]]) {
        const edge = best[i];
        if (sourceHandle === (edge.sourceHandle || 'bottom') && targetHandle === (edge.targetHandle || 'top')) continue;
        if (budget-- <= 0) return best;
        const trial = best.slice();
        trial[i] = { ...edge, sourceHandle, targetHandle };
        const candidate = scoreLayoutEdges(boxes, trial, mode, true);
        if (candidate + 1 < cost) {
          cost = candidate;
          best = trial;
        }
      }
    }
    if (start === best) break;
  }
  return best;
}
