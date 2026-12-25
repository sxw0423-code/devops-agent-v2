import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ViewportPortal, useViewport } from '@xyflow/react';
import { MousePointer2 } from 'lucide-react';
import { apiFetch } from '@/api/client';
import type { ArchGraphNode } from '@/api/types';
import { Badge } from '@/components/ui/primitives';
import { withBasePath } from '@/lib/basePath';
import { resolveNodeBoxMap, uid } from './archMeta';
import type { GraphEdgePath } from './archRouting';

type Point = { x: number; y: number };
type Motion = { cursor: Point | null; drag: (Point & { id: string }) | null };
type Peer = Motion & { client_id: string; username: string; display_name: string; editing?: string | null };
type Status = 'connecting' | 'online' | 'offline';

export function useArchPresence(
  systemId: string, enabled: boolean, onRevision: (revision: number) => void, editing: string | null,
) {
  const [status, setStatus] = useState<Status>('connecting');
  const [peers, setPeers] = useState<Peer[]>([]);
  const notify = useRef(onRevision);
  const selection = useRef(editing);
  const send = useRef<((motion?: Motion) => void) | null>(null);
  const move = useCallback((cursor: Point | null, drag: Motion['drag'] = null) => {
    send.current?.({ cursor, drag });
  }, []);
  useEffect(() => { notify.current = onRevision; }, [onRevision]);
  useEffect(() => {
    selection.current = editing;
    send.current?.();
  }, [editing]);

  useEffect(() => {
    setPeers([]);
    if (!enabled || !systemId || typeof EventSource === 'undefined') {
      setStatus('offline');
      return;
    }
    const url = `/api/v2/architecture/systems/${encodeURIComponent(systemId)}/collaboration`;
    const client_id = globalThis.crypto?.randomUUID?.() ?? uid('tab');
    let motion: Motion = { cursor: null, drag: null };
    let stream: EventSource | null = null;
    let pending: AbortController | null = null;
    let timer: number | undefined;
    let retry: number | undefined;
    let queued = false;
    let lastSent = 0;
    let lastFrame = 0;

    function close() {
      window.clearTimeout(retry);
      window.clearTimeout(timer);
      timer = undefined;
      stream?.close();
      stream = null;
      pending?.abort();
      pending = null;
    }
    function reconnect() {
      close();
      setStatus('offline');
      setPeers([]);
      if (navigator.onLine) retry = window.setTimeout(connect, 2000);
    }

    // At most one POST in flight. Coalesce movement, including the final drag release.
    function queue(next?: Motion) {
      if (next) motion = next;
      queued = true;
      if (!stream || pending || timer !== undefined) return;
      timer = window.setTimeout(async () => {
        timer = undefined;
        queued = false;
        lastSent = Date.now();
        const request = new AbortController();
        pending = request;
        try {
          await apiFetch(url, {
            method: 'POST', signal: request.signal,
            body: JSON.stringify({ client_id, ...motion, editing: selection.current }),
          });
          if (pending !== request) return;
          pending = null;
          if (queued) queue();
        } catch {
          if (pending === request) reconnect();
        }
      }, Math.max(0, lastSent + 150 - Date.now()));
    }

    function connect() {
      if (stream) return;
      window.clearTimeout(retry);
      const source = new EventSource(withBasePath(`${url}?client_id=${client_id}`));
      stream = source;
      lastFrame = Date.now();
      let revision: number | undefined;
      let previous = '[]';
      source.onmessage = event => {
        if (source !== stream) return;
        let frame: { revision: number; peers: Peer[] };
        try { frame = JSON.parse(event.data); } catch { return; }
        if (!Number.isSafeInteger(frame?.revision) || !Array.isArray(frame.peers)) return;
        lastFrame = Date.now();
        if (revision === undefined) setStatus('online');
        const others = frame.peers.filter(p => p.client_id !== client_id);
        const snapshot = JSON.stringify(others);
        if (previous !== snapshot) {
          previous = snapshot;
          setPeers(others);
        }
        // The first frame after reconnect also recovers edits missed during an outage.
        if (revision === undefined || frame.revision > revision) {
          revision = frame.revision;
          notify.current(revision);
        }
      };
      source.onerror = () => { if (source === stream) reconnect(); };
      queue();
    }
    function leave() {
      const joined = Boolean(stream);
      close();
      motion = { cursor: null, drag: null };
      if (joined) void apiFetch(url, {
        method: 'POST', keepalive: true, body: JSON.stringify({ client_id, leave: true }),
      }).catch(() => undefined); // The server also expires disconnected clients.
    }
    function onPageHide() {
      leave();
      setStatus('offline');
      setPeers([]);
    }

    send.current = queue;
    setStatus('connecting');
    // Defer opening until the subscription survives the initial StrictMode cleanup.
    retry = window.setTimeout(connect, 0);
    const heartbeat = window.setInterval(() => {
      if (!stream) return;
      if (Date.now() - lastFrame >= 15_000 || (pending && Date.now() - lastSent >= 15_000)) reconnect();
      else queue();
    }, 5000);
    window.addEventListener('offline', reconnect);
    window.addEventListener('online', connect);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', connect);
    return () => {
      send.current = null;
      window.clearInterval(heartbeat);
      window.removeEventListener('offline', reconnect);
      window.removeEventListener('online', connect);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', connect);
      leave();
    };
  }, [systemId, enabled]);
  return { peers, status, move };
}

const colors = ['#0369a1', '#047857', '#7c3aed', '#be185d', '#b45309', '#0e7490'];
function peerColor(peer: Peer) {
  let hash = 0;
  for (const ch of peer.client_id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return colors[hash % colors.length];
}
const nameOf = (peer: Peer) => peer.display_name?.trim() || peer.username;

export function ArchPresenceBadge({ peers, status, username }: { peers: Peer[]; status: Status; username?: string }) {
  if (typeof EventSource === 'undefined') {
    return <span title="当前浏览器不支持实时协同，仍可手动保存草稿"><Badge>单人编辑</Badge></span>;
  }
  const online = status === 'online';
  const editors = new Set([username, ...peers.map(p => p.username)]).size;
  const label = !online ? (status === 'connecting' ? '协同连接中' : '协同已断开，正在重连')
    : editors > 1 ? `${editors} 人协同` : peers.length ? '多窗口协同' : '协同在线';
  const title = online && peers.length ? [
    '修改会自动同步到工作草稿，发布仍需手动操作',
    ...peers.map(p => {
      const id = p.drag?.id ?? p.editing;
      return id ? `${nameOf(p)} · 正在编辑 ${id}` : nameOf(p);
    }),
  ].join('\n') : label;
  return (
    <span data-arch-presence={status} title={title} className="inline-flex shrink-0 whitespace-nowrap">
      <Badge tone={online ? 'success' : 'warning'}>
        <span className="h-1.5 w-1.5 rounded-full bg-current" />
        {label}
        {peers.length > 0 && (
          <span className="ml-0.5 flex -space-x-1">
            {peers.slice(0, 3).map(p => (
              <span key={p.client_id} data-arch-peer={p.client_id} aria-label={nameOf(p)}
                className="grid h-4 w-4 place-items-center rounded-full text-[10px] font-semibold text-white ring-1 ring-white"
                style={{ backgroundColor: peerColor(p) }}>{nameOf(p).slice(0, 1)}</span>
            ))}
          </span>
        )}
      </Badge>
    </span>
  );
}

export function ArchPresenceLayer({ peers, nodes, edgePaths }: {
  peers: Peer[]; nodes: ArchGraphNode[]; edgePaths?: Map<string, GraphEdgePath>;
}) {
  const { zoom } = useViewport();
  const boxes = useMemo(() => resolveNodeBoxMap(nodes), [nodes]);
  if (!peers.length) return null;
  return (
    <ViewportPortal>
      <div className="pointer-events-none absolute left-0 top-0 z-[1001] select-none" aria-hidden>
        {peers.map(peer => {
          const { cursor, drag, editing } = peer;
          const id = drag?.id ?? editing;
          const box = id && boxes.get(id);
          const edge = editing && !drag && edgePaths?.get(editing);
          const color = peerColor(peer);
          const point = cursor || drag || box || (edge && { x: edge.labelX, y: edge.labelY });
          return (
            <Fragment key={peer.client_id}>
              {box && (
                <div data-arch-drag={drag?.id} data-arch-editing={id}
                  className="absolute left-0 top-0 rounded-2xl motion-safe:transition-transform motion-safe:duration-150"
                  style={{
                    transform: `translate(${drag?.x ?? box.x}px, ${drag?.y ?? box.y}px)`, width: box.w, height: box.h,
                    outline: `${2 / zoom}px ${drag ? 'dashed' : 'solid'} ${color}`, backgroundColor: color + '12',
                  }} />
              )}
              {edge && <svg width="1" height="1" className="absolute overflow-visible">
                <path data-arch-editing={editing} d={edge.path} fill="none" stroke={color} strokeOpacity=".55" strokeWidth={4 / zoom} />
              </svg>}
              {point && (
                <div data-arch-cursor={cursor ? peer.client_id : undefined}
                  className="absolute left-0 top-0 origin-top-left motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-linear"
                  style={{ transform: `translate(${point.x}px, ${point.y}px) scale(${1 / zoom})` }}>
                  {cursor && <MousePointer2 size={18} fill={color} stroke="white" className="drop-shadow-sm" />}
                  <span className={`absolute ${cursor ? 'left-3 top-3' : 'bottom-1 left-0'} max-w-32 truncate rounded-md rounded-tl-sm px-1.5 py-0.5 text-[11px] font-medium text-white shadow-sm`}
                    style={{ backgroundColor: color }}>{nameOf(peer)}</span>
                </div>
              )}
            </Fragment>
          );
        })}
      </div>
    </ViewportPortal>
  );
}
