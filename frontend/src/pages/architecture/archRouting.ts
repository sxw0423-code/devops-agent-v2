import { getBezierPath, Position } from '@xyflow/react';
import type { ArchEdgeLinkScope, ArchGraphEdge, ArchNodeType, ArchRoutingMode } from '@/api/types';
import { addLineJumps } from './archLineJumps';

export interface ObstacleRect {
  id: string;
  type?: ArchNodeType;
  x: number;
  y: number;
  w: number;
  h: number;
  parentId?: string;
  isBackdropContainer?: boolean;
}

type NodeLookup = ReadonlyMap<string, Pick<ObstacleRect, 'id' | 'type' | 'parentId'> | ArchNodeType>;

function resolveNodeDatacenterId(nodeId: string, byId: NodeLookup): string | null {
  let cur = byId.get(nodeId);
  const seen = new Set<string>();
  while (cur && typeof cur === 'object' && !seen.has(cur.id)) {
    if (cur.type === 'datacenter') return cur.id;
    seen.add(cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return null;
}

export function isAutoCrossCenterEdge(
  edge: Pick<ArchGraphEdge, 'source' | 'target'>,
  nodeById?: NodeLookup,
) {
  if (!nodeById) return false;
  const srcDc = resolveNodeDatacenterId(edge.source, nodeById);
  const tgtDc = resolveNodeDatacenterId(edge.target, nodeById);
  return Boolean(srcDc && tgtDc && srcDc !== tgtDc);
}

export function resolveEdgeLinkScope(
  edge: Pick<ArchGraphEdge, 'source' | 'target' | 'data'>,
  byId?: NodeLookup,
): ArchEdgeLinkScope {
  if (edge.data?.linkScope === 'cross_center' || isAutoCrossCenterEdge(edge, byId)) return 'cross_center';
  const typeOf = (id: string) => {
    const value = byId?.get(id);
    return typeof value === 'string' ? value : value?.type;
  };
  const types = [typeOf(edge.source), typeOf(edge.target)];
  if (types.some(t => t === 'external' || t === 'external_layer' || t === 'external_source')) return 'external';
  return types.some(Boolean) ? 'internal' : edge.data?._linkScope ?? 'internal';
}

export interface PortOffsetInfo {
  sdx: number;
  sdy: number;
  tdx: number;
  tdy: number;
  laneOffset: number;
}

export interface DraggableSegment {
  midX: number;
  midY: number;
  axis: 'x' | 'y';
}

export interface RouteEdgeParams {
  sourceId: string;
  targetId: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  obstacles: ObstacleRect[];
  routingMode?: ArchRoutingMode;
  bendOffset?: number;
  laneOffset?: number;
}

export interface RoutedEdgeResult {
  path: string;
  labelX: number;
  labelY: number;
  avoided: boolean;
  draggableSegment?: DraggableSegment;
}

export function resolveSideAnchor(box: { x: number; y: number; w: number; h: number }, side: string): Pt {
  if (side === 'top') return { x: box.x + box.w / 2, y: box.y };
  if (side === 'bottom') return { x: box.x + box.w / 2, y: box.y + box.h };
  if (side === 'left') return { x: box.x, y: box.y + box.h / 2 };
  return { x: box.x + box.w, y: box.y + box.h / 2 };
}

interface CorridorItem {
  edgeId: string;
  axis: 'H' | 'V';
  sameSideMode: 'opposite' | 'positive' | 'negative';
  baseCoord: number;
  spanMin: number;
  spanMax: number;
  lowEndPos: number;
  highEndPos: number;
  startPos: number;
  endPos: number;
  availHalfGap: number;
}

function pairCorridorCrossings(a: CorridorItem, b: CorridorItem): number {
  // Number of crossings when `a` is routed at a smaller corridor coordinate than `b`.
  const inRange = (v: number, lo: number, hi: number) => v > lo + 0.5 && v < hi - 0.5;
  if (a.sameSideMode === 'opposite') {
    let c = 0;
    if (inRange(b.lowEndPos, a.spanMin, a.spanMax)) c += 1;
    if (inRange(a.highEndPos, b.spanMin, b.spanMax)) c += 1;
    return c;
  }
  if (a.sameSideMode === 'positive') {
    // Both endpoints lie on the smaller-coordinate side (e.g. bottom->bottom or right->right).
    // `b` is further out, so `b`'s two legs cross `a`'s corridor segment.
    let c = 0;
    if (inRange(b.startPos, a.spanMin, a.spanMax)) c += 1;
    if (inRange(b.endPos, a.spanMin, a.spanMax)) c += 1;
    return c;
  }
  // Both endpoints lie on the larger-coordinate side (e.g. top->top or left->left).
  // `a` is further out, so `a`'s two legs cross `b`'s corridor segment.
  let c = 0;
  if (inRange(a.startPos, b.spanMin, b.spanMax)) c += 1;
  if (inRange(a.endPos, b.spanMin, b.spanMax)) c += 1;
  return c;
}

type PortEdge = Pick<ArchGraphEdge, 'id' | 'source' | 'target' | 'sourceHandle' | 'targetHandle'>;
type PortBoxes = Map<string, Pick<ObstacleRect, 'x' | 'y' | 'w' | 'h'>>;

export function computePortOffsets(edges: PortEdge[], boxMap: PortBoxes) {
  return assignLanes(edges, boxMap, allocatePorts(edges, boxMap));
}

function allocatePorts(edges: PortEdge[], boxMap: PortBoxes) {
  const result = new Map<string, PortOffsetInfo>();
  for (const e of edges) {
    result.set(e.id, { sdx: 0, sdy: 0, tdx: 0, tdy: 0, laneOffset: 0 });
  }

  type EndRef = { edgeId: string; isSource: boolean; sortKey: number };
  const groups = new Map<string, { nodeId: string; side: string; items: EndRef[] }>();

  const pushEnd = (edgeId: string, nodeId: string, otherId: string, side: string, otherSide: string, isSource: boolean) => {
    const other = boxMap.get(otherId);
    const isHoriz = side === 'top' || side === 'bottom';
    const otherAnchor = other ? resolveSideAnchor(other, otherSide) : null;
    const sortKey = otherAnchor ? (isHoriz ? otherAnchor.x : otherAnchor.y) : 0;
    const key = `${nodeId}::${side}`;
    let g = groups.get(key);
    if (!g) {
      g = { nodeId, side, items: [] };
      groups.set(key, g);
    }
    g.items.push({ edgeId, isSource, sortKey });
  };

  for (const e of edges) {
    const sSide = e.sourceHandle || 'bottom';
    const tSide = e.targetHandle || 'top';
    pushEnd(e.id, e.source, e.target, sSide, tSide, true);
    pushEnd(e.id, e.target, e.source, tSide, sSide, false);
  }

  for (const g of groups.values()) {
    const k = g.items.length;
    if (k <= 1) continue;
    const box = boxMap.get(g.nodeId);
    const isHoriz = g.side === 'top' || g.side === 'bottom';
    const span = isHoriz
      ? Math.max(20, Math.min((box?.w ?? 168) - 34, (k - 1) * 26))
      : Math.max(16, Math.min((box?.h ?? 78) - 24, (k - 1) * 20));
    g.items.sort((a, b) => a.sortKey - b.sortKey || a.edgeId.localeCompare(b.edgeId));
    for (let i = 0; i < k; i++) {
      const ratio = i / (k - 1) - 0.5;
      const delta = Math.round(ratio * span);
      const info = result.get(g.items[i].edgeId)!;
      if (g.items[i].isSource) {
        if (isHoriz) info.sdx = delta;
        else info.sdy = delta;
      } else {
        if (isHoriz) info.tdx = delta;
        else info.tdy = delta;
      }
    }
  }

  return result;
}

function assignLanes(edges: PortEdge[], boxMap: PortBoxes, result: Map<string, PortOffsetInfo>) {
  // Phase 2: Corridor conflict resolution & crossing-minimized lane ordering.
  // Prevents overlapping trunks (fan-out, fan-in, and parallel cross-node edges)
  // and eliminates avoidable crossings right before target/source ports.
  const stub = 26;
  const corridorBuckets = new Map<string, CorridorItem[]>();
  const addCorridorItem = (item: CorridorItem) => {
    const bucketKey = `${item.axis}:${item.sameSideMode}`;
    let list = corridorBuckets.get(bucketKey);
    if (!list) {
      list = [];
      corridorBuckets.set(bucketKey, list);
    }
    list.push(item);
  };

  for (const e of edges) {
    const sBox = boxMap.get(e.source);
    const tBox = boxMap.get(e.target);
    if (!sBox || !tBox) continue;
    const info = result.get(e.id)!;
    const sSide = e.sourceHandle || 'bottom';
    const tSide = e.targetHandle || 'top';
    const sVert = sSide === 'top' || sSide === 'bottom';
    const tVert = tSide === 'top' || tSide === 'bottom';
    if (sVert !== tVert) continue;

    const sAnchor = resolveSideAnchor(sBox, sSide);
    const tAnchor = resolveSideAnchor(tBox, tSide);
    const sx = sAnchor.x + info.sdx;
    const sy = sAnchor.y + info.sdy;
    const tx = tAnchor.x + info.tdx;
    const ty = tAnchor.y + info.tdy;

    if (sVert) {
      const spanMin = Math.min(sx, tx);
      const spanMax = Math.max(sx, tx);
      if (spanMax - spanMin < 1) continue;
      const p1y = sy + (sSide === 'bottom' ? stub : -stub);
      const p2y = ty + (tSide === 'bottom' ? stub : -stub);
      const sameSide = sSide === tSide;
      const sameSideMode: CorridorItem['sameSideMode'] = !sameSide
        ? 'opposite'
        : sSide === 'bottom'
          ? 'positive'
          : 'negative';
      const baseCoord = sameSide
        ? sSide === 'bottom'
          ? Math.max(p1y, p2y) + 18
          : Math.min(p1y, p2y) - 18
        : (p1y + p2y) / 2;
      const availHalfGap = sameSide ? 64 : Math.max(12, Math.abs(ty - sy) / 2 - 16);
      const sIsLowerCoord = sy <= ty;
      addCorridorItem({
        edgeId: e.id,
        axis: 'H',
        sameSideMode,
        baseCoord,
        spanMin,
        spanMax,
        lowEndPos: sIsLowerCoord ? sx : tx,
        highEndPos: sIsLowerCoord ? tx : sx,
        startPos: sx,
        endPos: tx,
        availHalfGap,
      });
    } else {
      const spanMin = Math.min(sy, ty);
      const spanMax = Math.max(sy, ty);
      if (spanMax - spanMin < 1) continue;
      const p1x = sx + (sSide === 'right' ? stub : -stub);
      const p2x = tx + (tSide === 'right' ? stub : -stub);
      const sameSide = sSide === tSide;
      const sameSideMode: CorridorItem['sameSideMode'] = !sameSide
        ? 'opposite'
        : sSide === 'right'
          ? 'positive'
          : 'negative';
      const baseCoord = sameSide
        ? sSide === 'right'
          ? Math.max(p1x, p2x) + 18
          : Math.min(p1x, p2x) - 18
        : (p1x + p2x) / 2;
      const availHalfGap = sameSide ? 64 : Math.max(12, Math.abs(tx - sx) / 2 - 16);
      const sIsLowerCoord = sx <= tx;
      addCorridorItem({
        edgeId: e.id,
        axis: 'V',
        sameSideMode,
        baseCoord,
        spanMin,
        spanMax,
        lowEndPos: sIsLowerCoord ? sy : ty,
        highEndPos: sIsLowerCoord ? ty : sy,
        startPos: sy,
        endPos: ty,
        availHalfGap,
      });
    }
  }

  for (const items of corridorBuckets.values()) {
    if (items.length <= 1) continue;
    const visited = new Uint8Array(items.length);
    for (let i = 0; i < items.length; i++) {
      if (visited[i]) continue;
      const cluster: CorridorItem[] = [];
      const queue = [i];
      visited[i] = 1;
      while (queue.length > 0) {
        const curIdx = queue.shift()!;
        const cur = items[curIdx];
        cluster.push(cur);
        for (let j = 0; j < items.length; j++) {
          if (visited[j]) continue;
          const other = items[j];
          const closeCorridor = Math.abs(cur.baseCoord - other.baseCoord) <= 18;
          const spansOverlap = cur.spanMin <= other.spanMax + 12 && other.spanMin <= cur.spanMax + 12;
          if (closeCorridor && spansOverlap) {
            visited[j] = 1;
            queue.push(j);
          }
        }
      }
      if (cluster.length <= 1) continue;

      cluster.sort((a, b) => a.spanMin - b.spanMin || a.spanMax - b.spanMax || a.edgeId.localeCompare(b.edgeId));
      // Adjacent-swap local optimum: swapping adjacent (a, b) changes total cluster crossings
      // by exactly pairCorridorCrossings(b, a) - pairCorridorCrossings(a, b).
      const maxPasses = Math.min(cluster.length * 2, 24);
      for (let pass = 0; pass < maxPasses; pass++) {
        let swapped = false;
        for (let idx = 0; idx < cluster.length - 1; idx++) {
          const a = cluster[idx];
          const b = cluster[idx + 1];
          if (pairCorridorCrossings(b, a) < pairCorridorCrossings(a, b)) {
            cluster[idx] = b;
            cluster[idx + 1] = a;
            swapped = true;
          }
        }
        if (!swapped) break;
      }

      const k = cluster.length;
      const avgBase = cluster.reduce((sum, it) => sum + it.baseCoord, 0) / k;
      const minHalfGap = cluster.reduce((m, it) => Math.min(m, it.availHalfGap), Infinity);
      const step = k > 1 ? Math.max(8, Math.min(14, Math.floor((minHalfGap * 2) / (k - 1)))) : 14;
      for (let idx = 0; idx < k; idx++) {
        const it = cluster[idx];
        const targetCoord = avgBase + (idx - (k - 1) / 2) * step;
        const info = result.get(it.edgeId)!;
        info.laneOffset = Math.round(targetCoord - it.baseCoord);
      }
    }
  }

  return result;
}

interface Pt {
  x: number;
  y: number;
}

function dirVector(pos: Position): Pt {
  if (pos === Position.Left) return { x: -1, y: 0 };
  if (pos === Position.Right) return { x: 1, y: 0 };
  if (pos === Position.Top) return { x: 0, y: -1 };
  return { x: 0, y: 1 };
}

function pointInRect(x: number, y: number, r: ObstacleRect, pad: number): boolean {
  return x > r.x - pad && x < r.x + r.w + pad && y > r.y - pad && y < r.y + r.h + pad;
}

export function segIntersectsRect(a: Pt, b: Pt, r: ObstacleRect, pad: number): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  const rx1 = r.x - pad;
  const rx2 = r.x + r.w + pad;
  const ry1 = r.y - pad;
  const ry2 = r.y + r.h + pad;
  if (maxX <= rx1 || minX >= rx2 || maxY <= ry1 || minY >= ry2) return false;
  if (Math.abs(a.x - b.x) < 0.01) {
    return a.x > rx1 && a.x < rx2 && maxY > ry1 && minY < ry2;
  }
  if (Math.abs(a.y - b.y) < 0.01) {
    return a.y > ry1 && a.y < ry2 && maxX > rx1 && minX < rx2;
  }
  for (let i = 1; i <= 12; i++) {
    const t = i / 13;
    if (pointInRect(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, r, pad)) return true;
  }
  return false;
}

export function filterBlockingObstacles(
  allRects: ObstacleRect[],
  sourceId: string,
  targetId: string,
  byId = new Map(allRects.map((r) => [r.id, r])),
): ObstacleRect[] {
  const excluded = new Set<string>([sourceId, targetId]);
  const addAncestors = (startId: string) => {
    let cur = byId.get(startId)?.parentId;
    while (cur && !excluded.has(cur)) {
      excluded.add(cur);
      cur = byId.get(cur)?.parentId;
    }
  };
  addAncestors(sourceId);
  addAncestors(targetId);
  return allRects.filter((r) => {
    if (r.isBackdropContainer) return false;
    if (excluded.has(r.id)) return false;
    let anc = r.parentId;
    const seen = new Set<string>();
    while (anc && !seen.has(anc)) {
      if (anc === sourceId || anc === targetId) return false;
      seen.add(anc);
      anc = byId.get(anc)?.parentId;
    }
    return true;
  });
}
export function parseCubicBezier(pathStr: string): [Pt, Pt, Pt, Pt] | null {
  const nums = pathStr.match(/-?\d+(?:\.\d+)?/g);
  if (!nums || nums.length < 8) return null;
  return [
    { x: Number(nums[0]), y: Number(nums[1]) },
    { x: Number(nums[2]), y: Number(nums[3]) },
    { x: Number(nums[4]), y: Number(nums[5]) },
    { x: Number(nums[6]), y: Number(nums[7]) },
  ];
}

function bezierPathHitsObstacle(pathStr: string, obstacles: ObstacleRect[]): boolean {
  if (obstacles.length === 0) return false;
  const ctrl = parseCubicBezier(pathStr);
  if (!ctrl) return false;
  const [p0, p1, p2, p3] = ctrl;
  const steps = 36;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x;
    const y = mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y;
    for (const r of obstacles) {
      if (pointInRect(x, y, r, 14)) return true;
    }
  }
  return false;
}

function dedupeSorted(vals: number[], eps = 3): number[] {
  const sorted = [...vals].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || v - out[out.length - 1] > eps) out.push(Math.round(v * 10) / 10);
  }
  return out;
}

function buildSparseGrid(pStart: Pt, pEnd: Pt, gridRects: ObstacleRect[], pad: number) {
  const xs: number[] = [pStart.x, pEnd.x];
  const ys: number[] = [pStart.y, pEnd.y];
  let minX = Math.min(pStart.x, pEnd.x);
  let maxX = Math.max(pStart.x, pEnd.x);
  let minY = Math.min(pStart.y, pEnd.y);
  let maxY = Math.max(pStart.y, pEnd.y);

  for (const r of gridRects) {
    const l = r.x - pad;
    const ri = r.x + r.w + pad;
    const t = r.y - pad;
    const b = r.y + r.h + pad;
    xs.push(l, ri);
    ys.push(t, b);
    if (l < minX) minX = l;
    if (ri > maxX) maxX = ri;
    if (t < minY) minY = t;
    if (b > maxY) maxY = b;
  }

  // Wide outer detour tracks so bypassed edges arc generously around node clusters
  const outer = 68;
  xs.push(minX - outer, maxX + outer);
  ys.push(minY - outer, maxY + outer);

  const baseX = dedupeSorted(xs, 4);
  const baseY = dedupeSorted(ys, 4);
  const midX: number[] = [];
  for (let i = 0; i < baseX.length - 1; i++) {
    if (baseX[i + 1] - baseX[i] >= 24) midX.push((baseX[i] + baseX[i + 1]) / 2);
  }
  const midY: number[] = [];
  for (let i = 0; i < baseY.length - 1; i++) {
    if (baseY[i + 1] - baseY[i] >= 24) midY.push((baseY[i] + baseY[i + 1]) / 2);
  }

  return {
    xs: dedupeSorted([...baseX, ...midX], 3),
    ys: dedupeSorted([...baseY, ...midY], 3),
  };
}
function findNearestIdx(arr: number[], v: number): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < arr.length; i++) {
    const d = Math.abs(arr[i] - v);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function runOrthogonalAStar(
  pStart: Pt,
  pEnd: Pt,
  startDir: Pt,
  obstacles: ObstacleRect[],
  pad: number,
  softPenalty: number | null,
  gridRects?: ObstacleRect[],
): Pt[] | null {
  const { xs, ys } = buildSparseGrid(pStart, pEnd, gridRects || obstacles, pad);
  const cols = xs.length;
  const rows = ys.length;
  const si = findNearestIdx(xs, pStart.x);
  const sj = findNearestIdx(ys, pStart.y);
  const gi = findNearestIdx(xs, pEnd.x);
  const gj = findNearestIdx(ys, pEnd.y);
  if (si === gi && sj === gj) return [{ x: xs[si], y: ys[sj] }];

  const totalStates = cols * rows * 3;
  const gScore = new Float64Array(totalStates).fill(Infinity);
  const parent = new Int32Array(totalStates).fill(-1);
  const closed = new Uint8Array(totalStates);
  const stateKey = (i: number, j: number, dir: number) => (j * cols + i) * 3 + dir;

  const initDir = Math.abs(startDir.x) > 0 ? 1 : 2;
  const startState = stateKey(si, sj, initDir);
  gScore[startState] = 0;

  const heapF: number[] = [Math.abs(xs[gi] - xs[si]) + Math.abs(ys[gj] - ys[sj])];
  const heapS: number[] = [startState];
  const push = (f: number, s: number) => {
    let idx = heapF.length;
    heapF.push(f);
    heapS.push(s);
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (heapF[p] <= heapF[idx]) break;
      [heapF[p], heapF[idx]] = [heapF[idx], heapF[p]];
      [heapS[p], heapS[idx]] = [heapS[idx], heapS[p]];
      idx = p;
    }
  };
  const pop = (): number => {
    const top = heapS[0];
    const lf = heapF.pop()!;
    const ls = heapS.pop()!;
    if (heapF.length > 0) {
      heapF[0] = lf;
      heapS[0] = ls;
      let idx = 0;
      const n = heapF.length;
      while (true) {
        const l = idx * 2 + 1;
        const r = l + 1;
        let sm = idx;
        if (l < n && heapF[l] < heapF[sm]) sm = l;
        if (r < n && heapF[r] < heapF[sm]) sm = r;
        if (sm === idx) break;
        [heapF[sm], heapF[idx]] = [heapF[idx], heapF[sm]];
        [heapS[sm], heapS[idx]] = [heapS[idx], heapS[sm]];
        idx = sm;
      }
    }
    return top;
  };
  const turnPenalty = 260;
  const hardPad = Math.max(4, pad - 3);
  const hugPad = pad + 8;
  // Each grid step stays on one row or column. Cache only the rectangles
  // that can reach that line, including the wider clearance penalty.
  const byRow: ObstacleRect[][] = [];
  const byColumn: ObstacleRect[][] = [];
  let goalState = -1;
  let expansions = 0;
  const maxExpansions = 4000;

  while (heapS.length > 0 && expansions++ < maxExpansions) {
    const cur = pop();
    if (closed[cur]) continue;
    closed[cur] = 1;
    const dir = cur % 3;
    const cell = (cur - dir) / 3;
    const i = cell % cols;
    const j = (cell - i) / cols;
    if (i === gi && j === gj) {
      goalState = cur;
      break;
    }

    const curPt: Pt = { x: xs[i], y: ys[j] };
    const curG = gScore[cur];
    const neighbors: Array<[number, number, number]> = [
      [i - 1, j, 1],
      [i + 1, j, 1],
      [i, j - 1, 2],
      [i, j + 1, 2],
    ];
    for (const [ni, nj, ndir] of neighbors) {
      if (ni < 0 || ni >= cols || nj < 0 || nj >= rows) continue;
      const nextPt: Pt = { x: xs[ni], y: ys[nj] };
      let blocked = false;
      let hugging = false;
      const nearby = ndir === 1
        ? (byRow[j] ??= obstacles.filter(r => curPt.y > r.y - hugPad && curPt.y < r.y + r.h + hugPad))
        : (byColumn[i] ??= obstacles.filter(r => curPt.x > r.x - hugPad && curPt.x < r.x + r.w + hugPad));
      for (const r of nearby) {
        if (segIntersectsRect(curPt, nextPt, r, hardPad)) {
          blocked = true;
          break;
        }
        if (!hugging && segIntersectsRect(curPt, nextPt, r, hugPad)) {
          hugging = true;
        }
      }
      if (blocked && softPenalty === null) continue;
      const stepDist = Math.abs(nextPt.x - curPt.x) + Math.abs(nextPt.y - curPt.y);
      const turnCost = dir !== 0 && dir !== ndir ? turnPenalty : 0;
      const hugCost = hugging ? 180 : 0;
      const obsCost = blocked && softPenalty !== null ? softPenalty + stepDist * 4 : 0;
      const nextG = curG + stepDist + turnCost + hugCost + obsCost;
      const ns = stateKey(ni, nj, ndir);
      if (nextG < gScore[ns]) {
        gScore[ns] = nextG;
        parent[ns] = cur;
        const h = Math.abs(xs[gi] - nextPt.x) + Math.abs(ys[gj] - nextPt.y);
        push(nextG + h, ns);
      }
    }
  }

  if (goalState < 0) return null;
  const rev: Pt[] = [];
  let s = goalState;
  while (s >= 0) {
    const dir = s % 3;
    const cell = (s - dir) / 3;
    const i = cell % cols;
    const j = (cell - i) / cols;
    rev.push({ x: xs[i], y: ys[j] });
    s = parent[s];
  }
  rev.reverse();
  return rev;
}
function simplifyPolyline(pts: Pt[]): Pt[] {
  const dedup: Pt[] = [];
  for (const p of pts) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.5) dedup.push(p);
  }
  if (dedup.length <= 2) return dedup;
  const out: Pt[] = [dedup[0]];
  for (let i = 1; i < dedup.length - 1; i++) {
    const a = out[out.length - 1];
    const b = dedup[i];
    const c = dedup[i + 1];
    const sameX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
    const sameY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
    if (!sameX && !sameY) out.push(b);
  }
  out.push(dedup[dedup.length - 1]);
  return out;
}

function buildRoundedSvgPath(pts: Pt[], cornerRadius = 16, joins?: Set<Pt>): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  const fmt = (n: number) => Math.round(n * 10) / 10;
  let d = `M ${fmt(pts[0].x)} ${fmt(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    const len1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const len2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = joins?.has(curr) ? 0 : Math.min(cornerRadius, len1 / 2, len2 / 2);
    if (r < 1) {
      d += ` L ${fmt(curr.x)} ${fmt(curr.y)}`;
      continue;
    }
    const p1x = curr.x - ((curr.x - prev.x) / len1) * r;
    const p1y = curr.y - ((curr.y - prev.y) / len1) * r;
    const p2x = curr.x + ((next.x - curr.x) / len2) * r;
    const p2y = curr.y + ((next.y - curr.y) / len2) * r;
    d += ` L ${fmt(p1x)} ${fmt(p1y)} Q ${fmt(curr.x)} ${fmt(curr.y)} ${fmt(p2x)} ${fmt(p2y)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${fmt(last.x)} ${fmt(last.y)}`;
  return d;
}

export function pickLabelPoint(pts: Pt[]): Pt {
  if (pts.length < 2) return pts[0] || { x: 0, y: 0 };
  let bestLen = -1;
  let bestMid: Pt = { x: (pts[0].x + pts[pts.length - 1].x) / 2, y: (pts[0].y + pts[pts.length - 1].y) / 2 };
  const startIdx = pts.length > 3 ? 1 : 0;
  const endIdx = pts.length > 3 ? pts.length - 2 : pts.length - 1;
  for (let i = startIdx; i < endIdx; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > bestLen) {
      bestLen = len;
      bestMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
  }
  return bestMid;
}

function polylineHitsObstacle(pts: Pt[], obstacles: ObstacleRect[], pad: number): boolean {
  if (obstacles.length === 0 || pts.length < 2) return false;
  for (let i = 0; i < pts.length - 1; i++) {
    for (const r of obstacles) {
      if (segIntersectsRect(pts[i], pts[i + 1], r, pad)) return true;
    }
  }
  return false;
}

function pickDraggableSegment(pts: Pt[]): DraggableSegment | undefined {
  if (pts.length < 3) return undefined;
  let bestLen = 12;
  let best: DraggableSegment | undefined;
  const start = pts.length > 3 ? 1 : 0;
  const end = pts.length > 3 ? pts.length - 2 : pts.length - 1;
  for (let i = start; i < end; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = Math.abs(b.x - a.x);
    const dy = Math.abs(b.y - a.y);
    const len = Math.max(dx, dy);
    if (len >= bestLen) {
      bestLen = len;
      best = {
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
        // Horizontal segment moves vertically ('y'); vertical segment moves horizontally ('x')
        axis: dx >= dy ? 'y' : 'x',
      };
    }
  }
  return best;
}

export function buildSimpleOrthogonalPolyline(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  srcPos: Position,
  tgtPos: Position,
  offset: number,
  allowAutoLShape = true,
): Pt[] {
  const sDir = dirVector(srcPos);
  const tDir = dirVector(tgtPos);
  const stub = 26;
  const p1: Pt = { x: sx + sDir.x * stub, y: sy + sDir.y * stub };
  const p2: Pt = { x: tx + tDir.x * stub, y: ty + tDir.y * stub };
  const sVert = srcPos === Position.Top || srcPos === Position.Bottom;
  const tVert = tgtPos === Position.Top || tgtPos === Position.Bottom;

  if (sVert && tVert) {
    const sameSide = srcPos === tgtPos;
    const midY = sameSide
      ? (srcPos === Position.Bottom ? Math.max(p1.y, p2.y) + 18 : Math.min(p1.y, p2.y) - 18) + offset
      : (p1.y + p2.y) / 2 + offset;
    return simplifyPolyline([
      { x: sx, y: sy },
      { x: sx, y: midY },
      { x: tx, y: midY },
      { x: tx, y: ty },
    ]);
  }
  if (!sVert && !tVert) {
    const sameSide = srcPos === tgtPos;
    const midX = sameSide
      ? (srcPos === Position.Right ? Math.max(p1.x, p2.x) + 18 : Math.min(p1.x, p2.x) - 18) + offset
      : (p1.x + p2.x) / 2 + offset;
    return simplifyPolyline([
      { x: sx, y: sy },
      { x: midX, y: sy },
      { x: midX, y: ty },
      { x: tx, y: ty },
    ]);
  }
  // Orthogonal mix: one vertical, one horizontal
  if (sVert && !tVert) {
    const canCleanL = (sDir.y > 0 ? ty >= p1.y : ty <= p1.y) && (tDir.x > 0 ? sx >= p2.x : sx <= p2.x);
    if (canCleanL && (allowAutoLShape || Math.abs(offset) < 1)) {
      return simplifyPolyline([{ x: sx, y: sy }, { x: sx, y: ty }, { x: tx, y: ty }]);
    }
    const cornerY = ty + offset;
    const cornerX = p2.x;
    return simplifyPolyline([
      { x: sx, y: sy },
      { x: sx, y: Math.abs(offset) >= 1 ? cornerY : p1.y },
      { x: cornerX, y: Math.abs(offset) >= 1 ? cornerY : p1.y },
      { x: cornerX, y: ty },
      { x: tx, y: ty },
    ]);
  }
  // !sVert && tVert
  const canCleanL = (sDir.x > 0 ? tx >= p1.x : tx <= p1.x) && (tDir.y > 0 ? sy >= p2.y : sy <= p2.y);
  if (canCleanL && (allowAutoLShape || Math.abs(offset) < 1)) {
    return simplifyPolyline([{ x: sx, y: sy }, { x: tx, y: sy }, { x: tx, y: ty }]);
  }
  const cornerX = tx + offset;
  const cornerY = p2.y;
  return simplifyPolyline([
    { x: sx, y: sy },
    { x: Math.abs(offset) >= 1 ? cornerX : p1.x, y: sy },
    { x: Math.abs(offset) >= 1 ? cornerX : p1.x, y: cornerY },
    { x: tx, y: cornerY },
    { x: tx, y: ty },
  ]);
}

type Polyline = { points: Pt[]; avoided: boolean };
type Geometry = Polyline | RoutedEdgeResult;

function hasBend(offset = 0) {
  return Number.isFinite(offset) && Math.abs(offset) >= 2;
}

function planEdge(params: RouteEdgeParams, blocking: ObstacleRect[]): Geometry {
  const {
    sourceId, targetId, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
    obstacles, routingMode = 'bezier', bendOffset = 0, laneOffset = 0,
  } = params;
  let direct: Geometry;
  const orthogonal = routingMode === 'orthogonal';
  if (orthogonal) {
    const manual = hasBend(bendOffset);
    const points = buildSimpleOrthogonalPolyline(
      sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
      manual ? bendOffset : laneOffset, !manual,
    );
    direct = { points, avoided: false };
    if (manual || !polylineHitsObstacle(points, blocking, 12)) return direct;
  } else {
    const [path, labelX, labelY] = getBezierPath({
      sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
    });
    direct = { path, labelX, labelY, avoided: false };
    if (!bezierPathHitsObstacle(path, blocking)) return direct;
  }

  const sDir = dirVector(sourcePosition);
  const tDir = dirVector(targetPosition);
  const shift = orthogonal ? Math.max(-14, Math.min(14, Math.round(laneOffset * 0.5))) : 0;
  const pStart = { x: sourceX + sDir.x * (32 + shift), y: sourceY + sDir.y * (32 + shift) };
  const pEnd = { x: targetX + tDir.x * (32 - shift), y: targetY + tDir.y * (32 - shift) };
  const selfBodies = obstacles
    .filter((r) => r.id === sourceId || r.id === targetId)
    .map((r) => ({ ...r, x: r.x + 2, y: r.y + 2, w: Math.max(4, r.w - 4), h: Math.max(4, r.h - 4) }));
  const astarObstacles = [...blocking, ...selfBodies];
  const route =
    runOrthogonalAStar(pStart, pEnd, sDir, astarObstacles, 32, null, obstacles) ??
    runOrthogonalAStar(pStart, pEnd, sDir, astarObstacles, 20, null, obstacles) ??
    runOrthogonalAStar(pStart, pEnd, sDir, blocking, 14, null, obstacles) ??
    runOrthogonalAStar(pStart, pEnd, sDir, blocking, 14, 8000, obstacles);
  if (!route?.length) return direct;
  return {
    points: simplifyPolyline([{ x: sourceX, y: sourceY }, pStart, ...route, pEnd, { x: targetX, y: targetY }]),
    avoided: true,
  };
}

function drawEdge(route: Geometry, mode: ArchRoutingMode = 'bezier'): RoutedEdgeResult {
  if ('path' in route) return route;
  const { points, avoided } = route;
  const mid = pickLabelPoint(points);
  return {
    path: buildRoundedSvgPath(points, mode === 'bezier' ? 22 : avoided ? 18 : 14),
    labelX: mid.x, labelY: mid.y, avoided,
    draggableSegment: mode === 'orthogonal' ? pickDraggableSegment(points) : undefined,
  };
}

export function computeArchEdgePath(params: RouteEdgeParams): RoutedEdgeResult {
  const blocking = filterBlockingObstacles(params.obstacles, params.sourceId, params.targetId);
  return drawEdge(planEdge(params, blocking), params.routingMode);
}

type Segment = { a: Pt; b: Pt; edgeId: string };
type Tracks = { x: Segment[]; y: Segment[] };
const laneGap = 8;
const maxShift = 48;
const shifts: number[] = [];
for (let step = laneGap / 2; step <= maxShift; step += laneGap / 2) shifts.push(-step, step);

// Work on the actual post-A* paths. Different handle pairs and even different
// obstacle detours can converge on the very same channel between two rows.
function separateTrunks(
  points: Pt[], edgeId: string, tracks: Tracks, blocking: ObstacleRect[], source: ObstacleRect, target: ObstacleRect,
  badges: ObstacleRect[],
) {
  let laneShift = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const prev = points[i - 1], a = points[i], b = points[i + 1], next = points[i + 2];
    const axis = a.x === b.x ? 'x' : a.y === b.y ? 'y' : null;
    if (!axis || (!prev && !next)) continue;
    const along = axis === 'x' ? 'y' : 'x';
    const lo = Math.min(a[along], b[along]), hi = Math.max(a[along], b[along]);
    if (hi - lo < 10) continue;
    const base = a[axis];
    const occupied: number[] = [];
    for (const other of tracks[axis]) {
      if (other.edgeId === edgeId || Math.abs(other.a[axis] - base) > maxShift + laneGap) continue;
      const overlap = Math.min(hi, Math.max(other.a[along], other.b[along])) -
        Math.max(lo, Math.min(other.a[along], other.b[along]));
      if (overlap >= 10) occupied.push(other.a[axis]);
    }
    // Treat badges as soft lane reservations. Putting them into A*'s hard
    // obstacles can force an unrelated edge back through a real node.
    const nearby = badges.filter(r => r[along] < hi && r[along] + 24 > lo);
    const clearance = (coord: number) => {
      const gap = occupied.reduce((dist, v) => Math.min(dist, Math.abs(v - coord)), laneGap);
      return nearby.some(r => coord > r[axis] - 2 && coord < r[axis] + 26) ? gap / 2 : gap;
    };
    let best = clearance(base);
    if (best >= laneGap) continue;
    const endpoint = !prev ? source : !next ? target : null;
    let shift = 0;
    for (const delta of shifts) {
      const coord = base + delta;
      // Slide a port only along its own side. Never move a turn through the next one.
      if (endpoint && (Math.abs(delta) > 12 || coord < endpoint[axis] + 14 ||
        coord > endpoint[axis] + (axis === 'x' ? endpoint.w : endpoint.h) - 14)) continue;
      if ((prev && (coord - prev[axis]) * Math.sign(base - prev[axis]) < 14) ||
          (next && (coord - next[axis]) * Math.sign(base - next[axis]) < 14)) continue;
      const gap = clearance(coord);
      if (gap <= best) continue;
      const p = { ...a, [axis]: coord }, q = { ...b, [axis]: coord };
      const changed = [prev ?? p, p, q, next ?? q];
      if (polylineHitsObstacle(changed, blocking, 12) || polylineHitsObstacle(changed, [source, target], -1)) continue;
      shift = delta;
      best = gap;
      if (gap >= laneGap) break;
    }
    // The segment index holds these same points, so subsequent edges see the new lane.
    a[axis] = b[axis] = base + shift;
    if (points.length === 4 && prev && next) laneShift = shift;
  }
  return laneShift;
}

type Bundle = Pt & { ids: string[] };
export const minBundleGap = 52;
export type GraphEdgePath = RoutedEdgeResult & {
  laneOffset: number;
  points?: Pt[];
  bundle?: Bundle;
  haloPath?: string;
};

// Compare connection semantics independently of the faces. A shared port
// must not make e.g. replication and traffic look like a single flow.
export function bundleSignature(edge: ArchGraphEdge, boxes: Map<string, ObstacleRect>): string | undefined {
  const { source, target, data } = edge;
  if (source === target || hasBend(data?.bendOffset) || !boxes.has(source) || !boxes.has(target)) return;
  return JSON.stringify([
    resolveEdgeLinkScope(edge, boxes), data?.crossCenterKind, data?.direction ?? 'oneway',
    data?.lineStyle ?? 'solid', data?.strokeWidth ?? 1.8, data?.opacity ?? 1, data?.order,
    data?.protocol || '', data?.port || '',
  ]);
}

type PendingEdge = {
  edge: ArchGraphEdge; source: ObstacleRect; target: ObstacleRect;
  start: Pt; end: Pt; sourcePosition: Position; targetPosition: Position;
  blocking: ObstacleRect[]; offset: PortOffsetInfo;
};
type Branch = { id: string; points: Pt[]; tail: Pt[]; label: Pt; halfWidth: number };

function indexTrack(tracks: Tracks, edgeId: string, points: Pt[]) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (a.x === b.x) tracks.x.push({ a, b, edgeId });
    else if (a.y === b.y) tracks.y.push({ a, b, edgeId });
  }
}

// Reserve a shared trunk only for a single source OR a single destination.
// Assign each edge once so intersecting fans never turn into a many-to-many bus.
function reserveBundles(
  pending: PendingEdge[], boxes: Map<string, ObstacleRect>, mode: ArchRoutingMode,
  expanded: ReadonlySet<string> | undefined, paths: Map<string, GraphEdgePath>, tracks: Tracks,
) {
  const groups = new Map<string, { out: boolean; items: PendingEdge[] }>();
  for (const p of pending) {
    const { edge } = p;
    if (expanded?.has(edge.id) || (edge.data && '_bundleExpanded' in edge.data && edge.data._bundleExpanded)) continue;
    const signature = bundleSignature(edge, boxes);
    if (!signature) continue;
    for (const out of [true, false]) {
      const key = JSON.stringify([out, out ? edge.source : edge.target, out ? p.sourcePosition : p.targetPosition, signature]);
      const group = groups.get(key) ?? { out, items: [] };
      group.items.push(p);
      groups.set(key, group);
    }
  }
  const reserved: ObstacleRect[] = [];
  const fans = [...groups.entries()].filter(([, fan]) => fan.items.length > 1);
  fans.sort(([a, x], [b, y]) => y.items.length - x.items.length || a.localeCompare(b));
  for (const [, { out, items }] of fans) {
    const dir = dirVector(out ? items[0].sourcePosition : items[0].targetPosition);
    const axis = dir.x ? 'x' : 'y', cross = dir.x ? 'y' : 'x';
    const near = out ? 'start' : 'end', far = out ? 'end' : 'start';
    const farDirection = (p: PendingEdge) => dirVector(out ? p.targetPosition : p.sourcePosition);
    const gap = (p: PendingEdge) => dir[axis] * (p[far][axis] - p[near][axis]);
    const turnsBack = (p: PendingEdge) => p.sourcePosition === p.targetPosition;
    const remote = (p: PendingEdge) => out ? p.edge.target : p.edge.source;
    const candidates = items.filter(p => !paths.has(p.edge.id) && (turnsBack(p)
      ? Math.abs(p[far][cross] - p[near][cross]) >= minBundleGap : gap(p) >= minBundleGap));
    if (candidates.length < 2) continue;
    // Keep identical or parallel links independently selectable, including
    // routes which became parallel after folding a resource layer. They
    // should not prevent the other distinct branches from joining.
    const counts = new Map<string, number>();
    for (const p of candidates) counts.set(remote(p), (counts.get(remote(p)) ?? 0) + 1);
    const arms = candidates.filter(p => counts.get(remote(p)) === 1);
    if (arms.length < 2) continue;
    arms.sort((a, b) => a[near][cross] - b[near][cross] || a.edge.id.localeCompare(b.edge.id));
    const hub = { ...arms[Math.floor(arms.length / 2)][near] };
    // Centre an even fan on its own port only when no other links compete there.
    if (arms.length % 2 === 0 && arms.length === pending.filter(p => out
      ? p.source === arms[0].source && p.sourcePosition === arms[0].sourcePosition
      : p.target === arms[0].target && p.targetPosition === arms[0].targetPosition).length) {
      hub[cross] = (arms[0][near][cross] + arms.at(-1)![near][cross]) / 2;
    }
    // A U-shaped fan needs a bar beyond both ports, not between them.
    const span = Math.min(...arms.filter(p => !turnsBack(p)).map(gap));
    const centre = Number.isFinite(span) ? Math.round(span / 2) : Math.max(0, ...arms.map(gap)) + 44;
    // Pure elbows can turn straight off the stem. In a mixed fan reserve
    // the straight approaches first, then connect side ports to the same bar.
    const bar = arms.some(p => farDirection(p)[axis] !== 0);
    const leg = bar ? axis : cross, spread = bar ? cross : axis;
    if (bar) arms.sort((a, b) => Math.abs(farDirection(b)[axis]) - Math.abs(farDirection(a)[axis]));
    let best: { junction: Pt; branches: Branch[] } | undefined;
    for (const delta of [0, -12, 12, -24, 24, -36, 36, -48, 48]) {
      const depth = centre + delta;
      if (depth < 26 || depth > span - 26) continue;
      const junction = { ...hub, [axis]: hub[axis] + depth * dir[axis] };
      if (reserved.some(rect => pointInRect(junction.x, junction.y, rect, 16))) continue;
      const branches: Branch[] = [];
      for (const p of arms) {
        const end = p[far], farDir = farDirection(p);
        const approach = farDir.x ? 'x' : 'y';
        const distance = farDir[approach] * (junction[approach] - end[approach]);
        const halfWidth = p.edge.label?.trim() ? Math.max(18, p.edge.label.length * 5.5 + 10) : 0;
        const minimum = !halfWidth ? 26 : approach === 'y' ? 44 : 2 * halfWidth + 24;
        if (distance < minimum) continue;
        // A side port may need to turn early to clear a nearer card. The last
        // segment must still approach the authored face and fit its label.
        const sidePort = approach !== leg;
        const lengths = sidePort ? [minimum, minimum + 24, distance] : [distance];
        for (const length of lengths) {
          if (length > distance) continue;
          const tip = { ...end, [approach]: end[approach] + farDir[approach] * length };
          const fork = sidePort ? { ...tip, [leg]: junction[leg] } : tip;
          if (branches.some(b => Math.abs(b.tail[0][spread] - fork[spread]) < laneGap &&
            (bar || Math.sign(b.label[leg] - hub[leg]) === Math.sign(end[leg] - hub[leg])))) continue;
          const tail = sidePort ? [fork, tip, end] : [fork, end];
          const points = simplifyPolyline([hub, junction, ...tail]);
          if (turnsBack(p) && (Math.abs(end[cross] - hub[cross]) < 26 ||
            polylineHitsObstacle(points, [p.source, p.target], -1))) continue;
          if (polylineHitsObstacle(points, p.blocking, 14) || polylineHitsObstacle(points, reserved, 4)) continue;
          // Reject a shared lane coincident with an unrelated bus.
          if (tracks[leg].some(s => Math.abs(s.a[leg] - junction[leg]) < laneGap &&
            Math.min(Math.max(hub[spread], fork[spread]), Math.max(s.a[spread], s.b[spread])) -
            Math.max(Math.min(hub[spread], fork[spread]), Math.min(s.a[spread], s.b[spread])) >= 12)) continue;
          const label = { x: (tip.x + end.x) / 2, y: (tip.y + end.y) / 2 };
          if (halfWidth) {
            const left = { x: label.x - halfWidth, y: label.y }, right = { x: label.x + halfWidth, y: label.y };
            if (p.blocking.some(rect => segIntersectsRect(left, right, rect, 10)) ||
              reserved.some(rect => segIntersectsRect(left, right, rect, 12)) ||
              branches.some(b => Math.abs(b.label.y - label.y) < 24 && Math.abs(b.label.x - label.x) < b.halfWidth + halfWidth)) continue;
          }
          branches.push({ id: p.edge.id, points: out ? points : points.reverse(), tail, label, halfWidth });
          break;
        }
      }
      if (!best || branches.length > best.branches.length) best = { junction, branches };
      if (!bar || branches.length === arms.length) break;
    }
    if (!best || best.branches.length < 2) continue;
    const { junction, branches } = best;
    const bundle = { ...junction, ids: branches.map(b => b.id).sort() };
    reserved.push({ id: '', x: junction.x - 12, y: junction.y - 12, w: 24, h: 24 });
    const radius = mode === 'bezier' ? 18 : 8;
    // Rounding a T junction detaches its arm. Only the outside elbows of
    // the bus are corners, and no branch should erase the shared line.
    const joins = new Set([junction]);
    for (const { tail: [fork] } of branches) {
      const sign = Math.sign(fork[spread] - junction[spread]);
      if (branches.some(b => b.tail[0] !== fork && (b.tail[0][spread] - fork[spread]) * sign >= 0)) joins.add(fork);
    }
    for (const { id, points, tail, label } of branches) {
      const [fork, next] = tail;
      const inset = Math.min(radius + laneGap, Math.abs(next[leg] - fork[leg]) / 2);
      const start = { ...fork, [leg]: fork[leg] + Math.sign(next[leg] - fork[leg]) * inset };
      indexTrack(tracks, id, points);
      paths.set(id, {
        path: buildRoundedSvgPath(points, radius, joins),
        haloPath: buildRoundedSvgPath([start, ...tail.slice(1)], radius),
        labelX: label.x, labelY: label.y, laneOffset: 0, avoided: false, points, bundle,
      });
    }
  }
  return reserved;
}

// Layout can probe bundle membership without running A* on every other edge.
export function planBundles(
  edges: ArchGraphEdge[], boxes: Map<string, ObstacleRect>, mode: ArchRoutingMode, expanded?: ReadonlySet<string>,
) {
  const offsets = allocatePorts(edges, boxes);
  const obstacles = [...boxes.values()];
  const tracks: Tracks = { x: [], y: [] };
  const pending = edges.flatMap(edge => {
    const source = boxes.get(edge.source), target = boxes.get(edge.target);
    if (!source || !target) return [];
    const sourcePosition = (edge.sourceHandle || Position.Bottom) as Position;
    const targetPosition = (edge.targetHandle || Position.Top) as Position;
    const start = resolveSideAnchor(source, sourcePosition), end = resolveSideAnchor(target, targetPosition);
    const offset = offsets.get(edge.id)!;
    start.x += offset.sdx;
    start.y += offset.sdy;
    end.x += offset.tdx;
    end.y += offset.tdy;
    const blocking = filterBlockingObstacles(obstacles, edge.source, edge.target, boxes);
    return [{ edge, source, target, start, end, sourcePosition, targetPosition, blocking, offset }];
  });

  const paths = new Map<string, GraphEdgePath>();
  const reserved = reserveBundles(pending, boxes, mode, expanded, paths, tracks);
  return { offsets, obstacles, tracks, pending, paths, reserved };
}

export function planGraphEdges(
  edges: ArchGraphEdge[], boxes: Map<string, ObstacleRect>, mode: ArchRoutingMode, expanded?: ReadonlySet<string>,
) {
  const { offsets, obstacles, tracks, pending, paths, reserved } = planBundles(edges, boxes, mode, expanded);
  // The shared stems are already reserved in tracks. Allocating a separate
  // lane to every bundled member pushes unrelated links into adjacent nodes.
  const remaining = pending.filter(p => !paths.has(p.edge.id));
  assignLanes(remaining.map(p => p.edge), boxes, offsets);
  const plans = remaining.map(p => {
    const { edge, start, end, sourcePosition, targetPosition, offset, blocking } = p;
    const route = planEdge({
      sourceId: edge.source, targetId: edge.target, sourcePosition, targetPosition,
      sourceX: start.x, sourceY: start.y, targetX: end.x, targetY: end.y,
      obstacles, routingMode: mode, bendOffset: edge.data?.bendOffset, laneOffset: offset.laneOffset,
    }, blocking);
    if ('points' in route) indexTrack(tracks, edge.id, route.points);
    return { ...p, route };
  });

  // Moving a turn also changes each neighbouring segment. Revisit the
  // corridors in reverse order once, without moving manual bends or bundles.
  plans.sort((a, b) => Number(b.route.avoided) - Number(a.route.avoided) || a.edge.id.localeCompare(b.edge.id));
  for (const sweep of [plans.slice().reverse(), plans]) {
    for (const { edge, source, target, route, blocking, offset } of sweep) {
      if ('points' in route && !hasBend(edge.data?.bendOffset)) {
        offset.laneOffset += separateTrunks(route.points, edge.id, tracks, blocking, source, target, reserved);
      }
    }
  }
  for (const { edge, route, offset } of plans) {
    paths.set(edge.id, { ...drawEdge(route, mode), laneOffset: offset.laneOffset, points: 'points' in route ? route.points : undefined });
  }
  return paths;
}

// Jumps are a rendering detail. Keep the original geometry for layout scoring.
export function routeGraphEdges(
  edges: ArchGraphEdge[], boxes: Map<string, ObstacleRect>, mode: ArchRoutingMode, expanded?: ReadonlySet<string>,
) {
  const paths = planGraphEdges(edges, boxes, mode, expanded);
  addLineJumps(paths, edges);
  return paths;
}
