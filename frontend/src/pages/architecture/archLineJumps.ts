import type { ArchGraphEdge } from '@/api/types';
import type { GraphEdgePath } from './archRouting';

type Point = { x: number; y: number };
type Stop = Point & { distance: number; t: number };
type Crossing = { radius: number };
type Mark = { at: number; crossing: Crossing; sweep: number } | { at: number; crossing: Crossing; side: number };
type Run = {
  id: string; route: GraphEdgePath; commands: string[]; index: number;
  controls: Point[]; samples: Stop[]; length: number; marks: Mark[];
};
type Segment = {
  run: Run; a: Stop; b: Stop; dx: number; dy: number;
  left: number; right: number; top: number; bottom: number;
};

const jumpRadius = 6;
const clearance = 10;
const fmt = (n: number) => Math.round(n * 100) / 100;
const xy = (p: Point) => `${fmt(p.x)} ${fmt(p.y)}`;
const mix = (a: Point, b: Point, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

// The two intermediate points also give the tangent for an exact cubic subcurve.
function cubic([a, b, c, d]: Point[], t: number) {
  const mid = mix(b, c, t);
  const left = mix(mix(a, b, t), mid, t), right = mix(mid, mix(c, d, t), t);
  return { point: mix(left, right, t), dx: right.x - left.x, dy: right.y - left.y };
}

// Work on the actual straight portions between rounded corners, plus React
// Flow's direct cubic. Never put a bridge on the short Q at a bend.
function collectRuns(id: string, route: GraphEdgePath, segments: Segment[]) {
  const commands = route.path.split(/(?=[MLQC])/);
  let start: Point | undefined;
  for (const [index, command] of commands.entries()) {
    const values = command.slice(1).trim().split(/[ ,]+/).map(Number);
    const end = { x: values.at(-2)!, y: values.at(-1)! };
    if (start && (command[0] === 'L' || command[0] === 'C')) {
      const controls = command[0] === 'C'
        ? [start, { x: values[0], y: values[1] }, { x: values[2], y: values[3] }, end] : [];
      const straight = !controls.length || (controls.every(p => p.x === end.x) || controls.every(p => p.y === end.y)) &&
        controls.every(p => (p.x - controls[0].x) * (p.x - end.x) <= 0 && (p.y - controls[0].y) * (p.y - end.y) <= 0);
      const steps = straight ? 1 : 32;
      const samples: Stop[] = [{ ...start, distance: 0, t: 0 }];
      const run: Run = { id, route, commands, index, controls: straight ? [] : controls, samples, length: 0, marks: [] };
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const p = i === steps ? end : cubic(controls, t).point;
        const a = samples[i - 1], dx = p.x - a.x, dy = p.y - a.y;
        run.length += Math.hypot(dx, dy);
        const b = { ...p, distance: run.length, t };
        samples.push(b);
        if (dx || dy) segments.push({ run, a, b, dx, dy,
          left: Math.min(a.x, b.x), right: Math.max(a.x, b.x),
          top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) });
      }
    }
    start = end;
  }
}

function drawRun(run: Run) {
  const { samples, controls } = run;
  let previous = 0;
  function to(distance: number, mark?: Mark) {
    const i = samples.findIndex((p, i) => i > 0 && p.distance >= distance);
    const a = samples[i - 1], b = samples[i];
    const ratio = (distance - a.distance) / (b.distance - a.distance);
    const t = a.t + ratio * (b.t - a.t);
    const p = controls.length ? cubic(controls, t).point : mix(a, b, ratio);
    const from = previous;
    previous = t;
    if (mark) {
      if ('side' in mark) return `M ${xy(p)}`;
      const r = fmt(mark.crossing.radius);
      return `A ${r} ${r} 0 0 ${mark.sweep} ${xy(p)}`;
    }
    if (!controls.length) return `L ${xy(p)}`;
    const left = cubic(controls, from), right = cubic(controls, t), dt = t - from;
    return `C ${fmt(left.point.x + dt * left.dx)} ${fmt(left.point.y + dt * left.dy)} ${fmt(p.x - dt * right.dx)} ${fmt(p.y - dt * right.dy)} ${xy(p)}`;
  }
  const parts: string[] = [];
  for (const mark of run.marks) {
    const r = mark.crossing.radius;
    if (r < 3) continue;
    // Leave a short clearance on the lower wire under the crest. This
    // works even when hover or selection changes the SVG paint order.
    const centre = 'side' in mark ? mark.at + mark.side * r : mark.at;
    const half = 'side' in mark ? 2.6 : r;
    parts.push(to(centre - half), to(centre + half, mark));
  }
  if (!parts.length) return;
  parts.push(to(run.length));
  run.commands[run.index] = parts.join(' ') + ' ';
  run.route.path = run.commands.join('').trim();
  // The crossing itself provides the separation. A second full-width
  // background stroke would cut through the arc or erase the wire below it.
  run.route.haloPath = '';
}

// Keep the same crossing above its neighbour regardless of arrow direction,
// hover order or edge selection. Only the more horizontal wire arches.
export function addLineJumps(paths: Map<string, GraphEdgePath>, edges: ArchGraphEdge[]) {
  if (paths.size < 2) return;
  const segments: Segment[] = [];
  const touched = new Set<Run>();
  const crossings = new Map<string, Crossing>();
  const labels = new Map(edges.filter(e => e.label?.trim()).map(e => [e.id, Math.max(18, e.label!.length * 5.5 + 10)]));
  for (const [id, route] of paths) collectRuns(id, route, segments);
  function clear(run: Run, d: number, x: number, y: number) {
    if (d < clearance || run.length - d < clearance) return false;
    const { bundle, labelX, labelY } = run.route;
    if (bundle) {
      if (Math.hypot(x - bundle.x, y - bundle.y) < 20) return false;
      // A T which ends one branch lies inside a longer sibling's segment.
      if (bundle.ids.some(id => paths.get(id)?.points?.some(p =>
        Math.abs(p.x - x) < clearance && Math.abs(p.y - y) < clearance))) return false;
    }
    const width = labels.get(run.id);
    return !width || Math.abs(x - labelX) > width + clearance || Math.abs(y - labelY) > 19;
  }
  function mark(run: Run, item: Mark) {
    if (run.marks.some(m => m.crossing === item.crossing)) return;
    run.marks.push(item);
    touched.add(run);
  }
  segments.sort((a, b) => a.left - b.left || a.top - b.top || a.run.id.localeCompare(b.run.id));
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i];
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j];
      if (b.left > a.right) break;
      if (a.bottom < b.top || b.bottom < a.top || a.run.route === b.run.route ||
        (a.run.route.bundle && a.run.route.bundle === b.run.route.bundle)) continue;
      const det = a.dx * b.dy - a.dy * b.dx;
      const lenA = a.b.distance - a.a.distance, lenB = b.b.distance - b.a.distance;
      if (Math.abs(det) < 0.5 * lenA * lenB) continue;
      const dx = b.a.x - a.a.x, dy = b.a.y - a.a.y;
      const t = (dx * b.dy - dy * b.dx) / det, u = (dx * a.dy - dy * a.dx) / det;
      if (t < 0 || t >= 1 || u < 0 || u >= 1) continue;
      const da = a.a.distance + t * lenA, db = b.a.distance + u * lenB;
      const x = a.a.x + t * a.dx, y = a.a.y + t * a.dy;
      if (!clear(a.run, da, x, y) || !clear(b.run, db, x, y)) continue;
      const above = Math.abs(a.dx) / lenA >= Math.abs(b.dx) / lenB;
      const [over, under, at, below] = above ? [a, b, da, db] as const : [b, a, db, da] as const;
      const forward = over.dx > 0;
      // A shared trunk contributes one intersection per member. All of
      // them need exactly the same arc, but only one opening per lower wire.
      const key = `${fmt(x)},${fmt(y)}`;
      const crossing = crossings.get(key) ?? { radius: jumpRadius };
      crossings.set(key, crossing);
      mark(over.run, { crossing, at, sweep: forward ? 1 : 0 });
      const side = Math.sign(over.dx * under.dy - over.dy * under.dx) * (forward ? -1 : 1);
      mark(under.run, { crossing, at: below, side });
    }
  }
  // Shrink closely spaced jumps together so neither arc can cover the next.
  for (const { marks } of touched) {
    marks.sort((a, b) => a.at - b.at);
    for (let i = 1; i < marks.length; i++) {
      const left = marks[i - 1], right = marks[i];
      const limit = (right.at - left.at - 1) / 2;
      left.crossing.radius = Math.min(left.crossing.radius, limit);
      right.crossing.radius = Math.min(right.crossing.radius, limit);
    }
  }
  for (const run of touched) drawRun(run);
}
