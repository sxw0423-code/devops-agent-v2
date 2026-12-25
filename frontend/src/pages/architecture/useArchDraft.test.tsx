import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchGraphData } from '@/api/types';
import { useArchDraft } from './useArchDraft';

const api = vi.hoisted(() => vi.fn());
const room = vi.hoisted(() => ({ status: 'online', peers: [{}], notify: (_revision: number) => {} }));
vi.mock('@/api/client', () => ({ apiFetch: api }));
vi.mock('./ArchPresence', () => ({
  useArchPresence: (_id: string, _enabled: boolean, onRevision: typeof room.notify) => {
    room.notify = onRevision;
    return room;
  },
}));

const graph = (label: string, edgeLabel: string): ArchGraphData => ({
  nodes: [label, 'db'].map((name, i) => ({
    id: String(i), position: { x: 0, y: i * 200 }, type: 'service', data: { label: name },
  })),
  edges: [{ id: 'link', source: '0', target: '1', label: edgeLabel }],
});

async function session() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let revision = 1;
  let draft = graph('api', 'sql');
  const writes: { expected_draft_revision: number; graph: ArchGraphData }[] = [];
  api.mockImplementation(async (url: string, options: RequestInit) => {
    if (url.endsWith('/draft')) {
      const body = JSON.parse(String(options.body));
      writes.push(body);
      if (revision !== body.expected_draft_revision) throw Object.assign(new Error('版本冲突'), { status: 409 });
      draft = body.graph;
      revision++;
    }
    return { system: { draft_revision: revision, can_edit: true }, draft_graph: draft };
  });
  const { result, rerender } = renderHook(() => useArchDraft('s', true, null, false), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => expect(result.current.draftNodes[0]).toHaveLength(2));
  act(() => room.notify(revision));
  return {
    result, writes, rerender,
    local: (data: ArchGraphData) => act(() => {
      result.current.draftNodes[1](data.nodes);
      result.current.draftEdges[1](data.edges);
      result.current.setDirty(true);
    }),
    remote: (data: ArchGraphData, notify = true) => {
      draft = data;
      revision++;
      if (notify) act(() => room.notify(revision));
    },
  };
}

describe('shared draft synchronization', () => {
  beforeEach(() => {
    room.status = 'online';
    room.peers = [{}];
    api.mockReset();
  });

  it('rebases a rejected write on the latest revision and retries only the merged graph', async () => {
    const { result, writes, local, remote } = await session();
    local(graph('mine', 'sql'));
    remote(graph('api', 'remote edge'), false);
    act(() => result.current.triggerAutoSave());
    await waitFor(() => expect(writes).toHaveLength(2), { timeout: 2500 });
    expect(writes.map(w => w.expected_draft_revision)).toEqual([1, 2]);
    expect(writes[1].graph).toMatchObject(graph('mine', 'remote edge'));
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.syncError).toBe('');
  });

  it.each(['local', 'remote'] as const)('keeps the offline copy until the editor chooses %s for a conflict', async prefer => {
    const { result, writes, local, remote, rerender } = await session();
    room.status = 'offline';
    room.peers = [];
    rerender();
    local(graph('mine', 'local edge'));
    act(() => result.current.triggerAutoSave());
    expect(writes).toHaveLength(0);
    room.status = 'online';
    remote(graph('theirs', 'sql'));
    await waitFor(() => expect(result.current.conflicts).toHaveLength(1));
    expect(result.current.blocked).toBe(true);
    expect(result.current.draftNodes[0][0].data.label).toBe('mine');
    act(() => result.current.triggerAutoSave());
    expect(writes).toHaveLength(0);
    act(() => result.current.resolve(prefer));
    await waitFor(() => expect(writes).toHaveLength(1), { timeout: 2500 });
    expect(writes[0].expected_draft_revision).toBe(2);
    expect(writes[0].graph).toMatchObject(graph(prefer === 'local' ? 'mine' : 'theirs', 'local edge'));
  });

  it('applies a remote update only after dragging ends, keeping local selection out of the shared draft', async () => {
    const { result, writes, local, remote } = await session();
    act(() => result.current.setDragging(true));
    const moved = graph('api', 'sql');
    moved.nodes[0].position.x = 42;
    moved.nodes[0].selected = true;
    local(moved);
    remote(graph('new name', 'sql'));
    expect(result.current.draftNodes[0][0].data.label).toBe('api');
    act(() => result.current.setDragging(false));
    await waitFor(() => expect(writes).toHaveLength(1), { timeout: 2500 });
    expect(writes[0].graph.nodes[0]).toMatchObject({ position: { x: 42 }, data: { label: 'new name' } });
    expect(writes[0].graph.nodes[0].selected).toBeUndefined();
    expect(result.current.draftNodes[0][0].selected).toBe(true);
  });
});
