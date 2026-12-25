import type { ArchGraphNode } from '@/api/types';
import { resolveArchNodeSize } from './archMeta';

// Count unrelated gateways between the first and last consumer of each service.
export function callerGaps(order: ArchGraphNode[], shared: string[][]) {
  const index = new Map(order.map((n, i) => [n.id, i]));
  let holes = 0;
  for (const group of shared) {
    const positions = group.map(id => index.get(id)!);
    holes += Math.max(...positions) - Math.min(...positions) + 1 - group.length;
  }
  return holes;
}

// Move a whole gateway at once: adjacent swaps can get stuck on a flat score.
function orderGateways(roots: ArchGraphNode[], targets: ArchGraphNode[], upstream: Map<string, string[]>) {
  const ids = new Set(roots.map(n => n.id));
  const shared = targets.map(n => (upstream.get(n.id) ?? []).filter(id => ids.has(id)))
    .filter(group => group.length > 1 && group.length < roots.length);
  let best = callerGaps(roots, shared);
  for (let pass = 0; pass < 4 && best; pass++) {
    const start = best;
    for (let i = 0; i < roots.length && best; i++) {
      const [root] = roots.splice(i, 1);
      let slot = i;
      for (let j = 0; j <= roots.length && best; j++) {
        if (j === i) continue;
        const order = roots.slice();
        order.splice(j, 0, root);
        const cost = callerGaps(order, shared);
        if (cost < best) {
          best = cost;
          slot = j;
        }
      }
      roots.splice(slot, 0, root);
    }
    if (best === start) break;
  }
}

// Only application calls join branches. A shared database or a reference from
// the inspector must not fuse otherwise independent parts of the diagram.
export function regionCenters(
  rows: ArchGraphNode[][], upstream: Map<string, string[]>, stagger: boolean,
) {
  const services = rows.flat().filter(n => n.type === 'service' || n.type === 'load_balancer');
  const neighbors = new Map(services.map(n => [n.id, new Set<string>()]));
  for (const n of services) {
    for (const parent of upstream.get(n.id) ?? []) {
      if (!neighbors.has(parent)) continue;
      neighbors.get(parent)!.add(n.id);
      neighbors.get(n.id)!.add(parent);
    }
  }
  // Trace the longest service chain backwards from a sink. Keep its fork
  // centred but let the terminal siblings share the last row symmetrically.
  const depth = new Map<string, number>();
  const previous = new Map<string, string>();
  for (const n of services) {
    let length = 1;
    // Resolve equal-depth predecessors independently of edge insertion order.
    for (const parent of (upstream.get(n.id) ?? []).slice().sort()) {
      const next = (depth.get(parent) ?? 0) + 1;
      if (next <= length) continue;
      previous.set(n.id, parent);
      length = next;
    }
    depth.set(n.id, length);
  }
  const centers = new Map<string, number>();
  let left = 0;
  for (const root of rows[0]) {
    if (!neighbors.has(root.id) || centers.has(root.id)) continue;
    const group = new Set([root.id]);
    for (const id of group) for (const next of neighbors.get(id)!) group.add(next);
    const tiers = rows.map(row => row.filter(n => group.has(n.id)));
    const roots = tiers[0];
    const shared = roots.length > 1;
    const members = tiers.flat();
    const pitch = Math.max(...members.map(n => resolveArchNodeSize(n).w)) + (shared ? 80 : 64);
    const spine = new Set<string>();
    if (shared) {
      orderGateways(roots, members, upstream);
      const last = members.reduce((a, b) => depth.get(a.id)! >= depth.get(b.id)! ? a : b);
      for (let id = previous.get(last.id); id; id = previous.get(id)) spine.add(id);
    }

    // Private branches fan out symmetrically. In a funnel, offer both an
    // aligned grid and open channels either side of the main call chain.
    const local = new Map<string, number>();
    for (const row of tiers) {
      if (row !== roots) {
        const target = (n: ArchGraphNode) => {
          const callers = (upstream.get(n.id) ?? []).filter(id => local.has(id));
          return callers.length ? callers.reduce((s, id) => s + local.get(id)!, 0) / callers.length : 0;
        };
        row.sort((a, b) => target(a) - target(b));
      }
      const pivot = row !== roots && stagger ? row.findIndex(n => spine.has(n.id)) : -1;
      row.forEach((n, i) => {
        let slot = i - (row.length - 1) / 2;
        if (pivot >= 0) slot = (i - pivot) * 1.25;
        if (shared && stagger && row === roots && Math.abs(slot) > 1) slot += Math.sign(slot) / 2;
        local.set(n.id, Math.round(slot * pitch));
      });
    }
    const offset = left - Math.min(...local.values()) + pitch / 2;
    for (const [id, x] of local) centers.set(id, x + offset);
    left = offset + Math.max(...local.values()) + pitch / 2 + 64;
  }
  return centers;
}
