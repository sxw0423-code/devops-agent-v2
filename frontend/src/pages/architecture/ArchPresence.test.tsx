import { StrictMode } from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArchPresenceBadge, ArchPresenceLayer, useArchPresence } from './ArchPresence';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiFetch: post }));
vi.mock('@xyflow/react', async (original) => ({
  ...await original<typeof import('@xyflow/react')>(),
  ViewportPortal: ({ children }: { children: React.ReactNode }) => children,
  useViewport: () => ({ zoom: 0.5 }),
}));

const peer = {
  client_id: 'other', username: 'alice', display_name: '张艾',
  cursor: { x: 45, y: 23 }, drag: { id: 'node', x: 20, y: 10 },
};
const streams: Stream[] = [];
class Stream {
  url: string;
  constructor(url: string) { this.url = url; streams.push(this); }
  close = vi.fn();
  onmessage?: (ev: { data: string }) => void;
  onerror?: () => void;
  frame(revision: number, peers: unknown[] = []) {
    act(() => this.onmessage?.({ data: JSON.stringify({ revision, peers }) }));
  }
}
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = () => JSON.parse(post.mock.lastCall![1].body);

describe('architecture draft presence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', Stream);
    vi.stubGlobal('__BASE_PATH__', '/ops');
    streams.length = 0;
    post.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('joins once under StrictMode, skips self echoes and announces only new revisions', async () => {
    const notify = vi.fn();
    const { result, unmount } = renderHook(() => useArchPresence('demo', true, notify, null), { wrapper: StrictMode });
    await tick(5);
    expect(streams).toHaveLength(1);
    const stream = streams[0];
    const { client_id } = sent();
    expect(stream.url).toBe(`/ops/api/v2/architecture/systems/demo/collaboration?client_id=${client_id}`);
    stream.frame(2, [{ ...peer, client_id }, peer]);
    const original = result.current.peers;
    expect(original).toEqual([peer]);
    stream.frame(2, [peer]);
    expect(result.current.peers).toBe(original);
    stream.frame(3);
    expect(result.current.status).toBe('online');
    expect(notify.mock.calls).toEqual([[2], [3]]);
    await tick(5000);
    expect(post).toHaveBeenCalledTimes(2);
    unmount();
    expect(stream.close).toHaveBeenCalledOnce();
    expect(sent()).toEqual({ client_id, leave: true });
    expect(post.mock.lastCall![1].keepalive).toBe(true);
    await tick(20000);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('coalesces drag motion, selection changes and a final release even with a slow POST', async () => {
    let finish!: () => void;
    post.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const { result, rerender } = renderHook(
      (id: string | null) => useArchPresence('s', true, vi.fn(), id), { initialProps: null as string | null },
    );
    await tick(5);
    result.current.move({ x: 1, y: 1 });
    result.current.move(peer.cursor, peer.drag);
    rerender('node');
    await tick(500);
    expect(post).toHaveBeenCalledOnce();
    finish();
    await tick(5);
    expect(sent()).toMatchObject({ cursor: peer.cursor, drag: peer.drag, editing: 'node' });
    result.current.move({ x: 5, y: 6 }, peer.drag);
    result.current.move(null);
    rerender(null);
    await tick(100);
    expect(post).toHaveBeenCalledTimes(2);
    await tick(50);
    expect(sent()).toMatchObject({ cursor: null, drag: null, editing: null });
  });

  it('clears stale peers, ignores old streams and recovers the revision after outages and page restore', async () => {
    const notify = vi.fn();
    const { result } = renderHook(() => useArchPresence('s', true, notify, null));
    await tick(5);
    streams[0].frame(1, [peer]);
    act(() => streams[0].onerror?.());
    expect(result.current.status).toBe('offline');
    expect(result.current.peers).toEqual([]);
    await tick(2005);
    streams[0].frame(5, [peer]);
    streams[1].frame(1);
    expect(result.current.peers).toEqual([]);
    expect(result.current.status).toBe('online');
    await tick(20000);
    expect(streams[1].close).toHaveBeenCalledOnce();
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(sent().leave).toBe(true);
    act(() => window.dispatchEvent(new Event('pageshow')));
    streams.at(-1)!.frame(4);
    expect(notify.mock.calls).toEqual([[1], [1], [4]]);
  });

  it('does not send presence in read-only or unsupported clients', async () => {
    const { rerender } = renderHook(enabled => useArchPresence('demo', enabled, vi.fn(), null), { initialProps: false });
    await tick(10);
    vi.stubGlobal('EventSource', undefined);
    rerender(true);
    await tick(5000);
    expect(post).not.toHaveBeenCalled();
    expect(streams).toHaveLength(0);
    render(<ArchPresenceBadge peers={[]} status="offline" />);
    expect(screen.getByText('单人编辑')).toBeInTheDocument();
  });

  it('recovers a failed heartbeat and stops retries after switching to read-only', async () => {
    post.mockRejectedValueOnce(new TypeError('offline'));
    const { result, rerender } = renderHook(enabled => useArchPresence('demo', enabled, vi.fn(), null), { initialProps: true });
    await tick(5);
    expect(result.current.status).toBe('offline');
    await tick(2000);
    streams[1].frame(2, [peer]);
    expect(result.current.status).toBe('online');
    rerender(false);
    expect(result.current.peers).toEqual([]);
    expect(sent().leave).toBe(true);
    await tick(20000);
    expect(streams).toHaveLength(2);
  });

  it('draws the peer name at constant screen size and a separate drag preview in world coordinates', () => {
    const { container } = render(<>
      <ArchPresenceBadge peers={[peer]} status="online" />
      <ArchPresenceLayer peers={[peer]} nodes={[{ id: 'node', type: 'service', position: { x: 4, y: 6 }, data: {} }]} />
    </>);
    expect(screen.getByText('2 人协同')).toBeInTheDocument();
    expect(container.querySelector('[data-arch-presence]')?.getAttribute('title')).toContain('张艾 · 正在编辑 node');
    expect(screen.getByText('张艾').parentElement).toHaveStyle({ transform: 'translate(45px, 23px) scale(2)' });
    expect(container.querySelector('[data-arch-drag="node"]')).toHaveStyle({ transform: 'translate(20px, 10px)' });
  });
});
