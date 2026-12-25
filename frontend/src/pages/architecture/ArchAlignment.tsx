import { ViewportPortal, useViewport, type NodeChange } from '@xyflow/react';
import type { ArchGraphNode } from '@/api/types';
import { resolveAbsolutePos, resolveArchNodeSize } from './archMeta';

type Point = ArchGraphNode['position'];
type Box = Point & { w: number; h: number };
export type Guide = { axis: 'x' | 'y'; at: number; start: number; end: number };

const snapPixels = 6;

function nearestAnchor(axis: 'x' | 'y', box: Box, peers: Box[], tolerance: number) {
  const size = axis === 'x' ? 'w' : 'h';
  const cross = axis === 'x' ? 'y' : 'x';
  let best: { delta: number; at: number; peer: Box; gap: number } | undefined;
  // Try the handle centres first. Ignore floating-point noise between
  // equivalent anchors so a guide doesn't flicker from centre to edge.
  for (const fraction of [0.5, 0, 1]) {
    for (const peer of peers) {
      const delta = peer[axis] - box[axis] + (peer[size] - box[size]) * fraction;
      if (Math.abs(delta) > tolerance) continue;
      const gap = Math.abs(peer[cross] - box[cross]);
      if (best) {
        const difference = Math.abs(delta) - Math.abs(best.delta);
        if (difference > 1e-6 || (Math.abs(difference) <= 1e-6 && gap >= best.gap)) continue;
      }
      best = { delta, at: peer[axis] + peer[size] * fraction, peer, gap };
    }
  }
  return best;
}

export function alignDrag(changes: NodeChange[], byId: Map<string, ArchGraphNode>, zoom: number) {
  // All members of a selection move by one delta. Work in their parent's
  // coordinates and transform only the guides to absolute flow coordinates.
  const moving = new Map<string, Point>();
  let parentId: string | undefined;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const c of changes) {
    if (c.type !== 'position' || !c.dragging || !c.position) continue;
    const node = byId.get(c.id);
    if (!node || (moving.size && (node.parentId || '') !== parentId)) return;
    parentId = node.parentId || '';
    moving.set(c.id, c.position);
    const { w, h } = resolveArchNodeSize(node);
    left = Math.min(left, c.position.x);
    top = Math.min(top, c.position.y);
    right = Math.max(right, c.position.x + w);
    bottom = Math.max(bottom, c.position.y + h);
  }
  if (!moving.size) return;
  const peers: Box[] = [];
  for (const node of byId.values()) {
    if ((node.parentId || '') !== parentId || moving.has(node.id)) continue;
    peers.push({ ...node.position, ...resolveArchNodeSize(node) });
  }
  const box = { x: left, y: top, w: right - left, h: bottom - top };
  const x = nearestAnchor('x', box, peers, snapPixels / zoom);
  const y = nearestAnchor('y', box, peers, snapPixels / zoom);
  if (!x && !y) return;
  const dx = x?.delta ?? 0, dy = y?.delta ?? 0;
  for (const [id, p] of moving) moving.set(id, { x: p.x + dx, y: p.y + dy });

  const parent = parentId && byId.get(parentId);
  const origin = parent ? resolveAbsolutePos(parent, byId) : { x: 0, y: 0 };
  const guides: Guide[] = [];
  if (x) guides.push({
    axis: 'x', at: origin.x + x.at, start: origin.y + Math.min(top + dy, x.peer.y),
    end: origin.y + Math.max(bottom + dy, x.peer.y + x.peer.h),
  });
  if (y) guides.push({
    axis: 'y', at: origin.y + y.at, start: origin.x + Math.min(left + dx, y.peer.x),
    end: origin.x + Math.max(right + dx, y.peer.x + y.peer.w),
  });
  return { positions: moving, guides };
}

export function ArchAlignmentGuides({ guides }: { guides: Guide[] }) {
  const { zoom } = useViewport();
  return (
    <ViewportPortal>
      <svg aria-hidden width="1" height="1"
        className="pointer-events-none absolute left-0 top-0 z-[1000] overflow-visible text-sky-600 dark:text-sky-400">
        {guides.map(({ axis, at, start, end }) => {
          const from = start - 8 / zoom, to = end + 8 / zoom;
          const path = axis === 'x' ? `M${at} ${from}V${to}` : `M${from} ${at}H${to}`;
          return (
            <g key={axis} data-arch-guide={axis} stroke="currentColor" fill="var(--surface)" strokeWidth={1.25 / zoom}>
              <path d={path} strokeDasharray={`${5 / zoom} ${3 / zoom}`} />
              {[from, to].map(pos => (
                <circle key={pos} cx={axis === 'x' ? at : pos} cy={axis === 'y' ? at : pos} r={2.5 / zoom} />
              ))}
            </g>
          );
        })}
      </svg>
    </ViewportPortal>
  );
}
