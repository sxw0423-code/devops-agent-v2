import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArchPoolManager } from './ArchPoolManager';

const apiFetchMock = vi.fn();
const auth = { isAdmin: true, hasPerm: (perm: string): boolean => perm === 'arch:edit' };
vi.mock('@/api/client', () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

const systems = ['订单系统', '支付系统', '账单系统'].map((name, i) => ({
  id: 'sys' + i, name, code: 'APP' + i, description: '', owner_username: 'alice', collaborators: [],
  draft_revision: 1, published_version: 1, has_unpublished_changes: false, can_edit: i === 0,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
}));
const host = (id: string) => ({
  id, host_name: 'vm-' + id, ciid: 'CI-' + id, owner_system_id: 'sys0', owner_system_name: '订单系统',
  status: 'active', allocation_mode: 'exclusive', can_share: true, can_delete: true,
});
const poolUrl = '/api/v2/architecture/pool';
const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const checkbox = (name: string) => screen.getByLabelText(name);
const selectPage = () => fireEvent.click(checkbox('全选本页'));

function renderPool(items: Record<string, unknown[]>) {
  const batch = vi.fn(async (_path: string, body: { asset_ids: string[] }): Promise<{
    succeeded: string[]; failed: { id: string; reason: string }[];
  }> => ({ succeeded: body.asset_ids, failed: [] }));
  apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/v2/architecture/systems/linkable') return systems;
    if (path.endsWith('/action')) return { ok: true };
    if (init?.method === 'POST') return batch(path, JSON.parse(String(init.body)));
    const params = new URL(path, 'http://localhost').searchParams;
    const kind = params.get('kind') || 'hosts';
    const rows = items[kind] ?? [];
    const page = Number(params.get('page') || 1);
    const size = Number(params.get('page_size') || 20);
    return {
      hosts: [], containers: [], middlewares: [], storages: [], externals: [],
      [kind]: rows.slice((page - 1) * size, page * size),
      filtered_counts: Object.fromEntries(Object.entries(items).map(([key, values]) => [key, values.length])),
      pagination: { kind, page, page_size: size, total: rows.length, total_pages: Math.max(1, Math.ceil(rows.length / size)) },
    };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ArchPoolManager systems={systems.slice(0, 2)} canEditAny onOpenImport={vi.fn()} />
    </QueryClientProvider>,
  );
  return batch;
}

describe('production pool batch actions', () => {
  beforeEach(() => {
    auth.isAdmin = true;
    auth.hasPerm = () => true;
    apiFetchMock.mockReset();
  });

  it('selects only the current page, retains other pages and deletes only after confirmation', async () => {
    const batch = renderPool({ hosts: Array.from({ length: 22 }, (_, i) => host(String(i + 1))) });
    fireEvent.click(await screen.findByLabelText('选择 vm-1'));
    expect(checkbox('全选本页')).toBePartiallyChecked();
    click('下一页');
    await screen.findByLabelText('选择 vm-21');
    expect(checkbox('全选本页')).not.toBeChecked();
    selectPage();
    expect(checkbox('选择 vm-21')).toBeChecked();
    expect(checkbox('选择 vm-22')).toBeChecked();
    fireEvent.click(checkbox('选择 vm-22'));
    click('上一页');
    expect(await screen.findByLabelText('选择 vm-1')).toBeChecked();
    expect(checkbox('选择 vm-2')).not.toBeChecked();
    click('批量删除');
    click('取消');
    expect(batch).not.toHaveBeenCalled();
    click('批量删除');
    click('确认删除');
    await waitFor(() => expect(batch).toHaveBeenCalledExactlyOnceWith(poolUrl + '/batch-delete', {
      kind: 'hosts', asset_ids: ['1', '21'],
    }));
  });

  it('clears the selection explicitly and when changing filters or resource types', async () => {
    renderPool({ hosts: [host('1'), host('2')], containers: [{ ...host('1'), resource_type: 'container' }] });
    await screen.findByLabelText('选择 vm-1');
    selectPage();
    click('清空选择');
    expect(checkbox('选择 vm-1')).not.toBeChecked();
    selectPage();
    fireEvent.change(screen.getByPlaceholderText(/搜索主机名/), { target: { value: 'vm' } });
    await waitFor(() => expect(checkbox('选择 vm-1')).not.toBeChecked());
    await waitFor(() => expect(checkbox('全选本页')).toBeEnabled());
    selectPage();
    expect(checkbox('选择 vm-1')).toBeChecked();
    fireEvent.click(screen.getByText('容器实例 (1)'));
    await screen.findByText('容器 IP');
    expect(checkbox('选择 vm-1')).not.toBeChecked();
  });

  it('skips allocated hosts and retries only failed eligible items', async () => {
    const batch = renderPool({ hosts: [
      host('a'), host('b'), { ...host('c'), is_allocated: true, allocated_systems: [{ id: 'sys0', name: '订单系统' }] },
    ] });
    batch.mockResolvedValueOnce({ succeeded: ['a'], failed: [{ id: 'b', reason: '资源状态已变更' }] });
    await screen.findByLabelText('选择 vm-a');
    selectPage();
    click('批量删除');
    click('确认删除');
    await screen.findByText(/资源状态已变更/);
    expect(batch).toHaveBeenCalledExactlyOnceWith(poolUrl + '/batch-delete', { kind: 'hosts', asset_ids: ['a', 'b'] });
    expect(checkbox('选择 vm-a')).not.toBeChecked();
    expect(checkbox('选择 vm-b')).toBeChecked();
    expect(checkbox('选择 vm-c')).toBeChecked();
    click('批量删除');
    click('确认删除');
    await waitFor(() => expect(batch).toHaveBeenNthCalledWith(2, poolUrl + '/batch-delete', { kind: 'hosts', asset_ids: ['b'] }));
    await waitFor(() => expect(checkbox('选择 vm-b')).not.toBeChecked());
    expect(button('批量删除')).toBeDisabled();
    expect(screen.queryByText(/资源状态已变更/)).not.toBeInTheDocument();
  });

  it('retries only the unfinished part when a selection exceeds 200 items', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => String(i + 1));
    const batch = renderPool({ hosts: ids.map(host) });
    batch.mockResolvedValueOnce({ succeeded: ids.slice(0, 200), failed: [] })
      .mockRejectedValueOnce(new Error('连接中断'));
    await screen.findByLabelText('选择 vm-1');
    HTMLElement.prototype.scrollIntoView ??= vi.fn();
    fireEvent.keyDown(screen.getByLabelText('每页条数'), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByText('100 条/页'));
    for (const lastId of [100, 200, 201]) {
      if (lastId !== 100) click('下一页');
      await screen.findByLabelText('选择 vm-' + lastId);
      selectPage();
    }
    click('批量删除');
    click('确认删除');
    await screen.findByText(/连接中断/);
    expect(batch.mock.calls.map(([, body]) => body.asset_ids)).toEqual([ids.slice(0, 200), ['201']]);
    expect(screen.getByText('已选 1 项')).toBeInTheDocument();
    click('批量删除');
    click('确认删除');
    await waitFor(() => expect(batch).toHaveBeenNthCalledWith(3, poolUrl + '/batch-delete', {
      kind: 'hosts', asset_ids: ['201'],
    }));
    await waitFor(() => expect(checkbox('选择 vm-201')).not.toBeChecked());
  });

  it('adds a linkable system to permitted containers without sending prior recipients as replacements', async () => {
    auth.isAdmin = false;
    auth.hasPerm = perm => perm === 'arch:edit';
    const batch = renderPool({
      containers: ['a', 'b', 'c'].map(id => ({
        ...host(id), resource_type: 'container', can_delete: false, can_share: id !== 'c',
        shared_system_ids: id === 'a' ? ['sys1'] : [],
      })),
    });
    fireEvent.click(await screen.findByText('容器实例 (3)'));
    await screen.findByLabelText('选择 vm-a');
    expect(checkbox('选择 vm-c')).toBeDisabled();
    selectPage();
    expect(screen.queryByRole('button', { name: '批量删除' })).not.toBeInTheDocument();
    click('批量分享');
    expect(button('保存分享')).toBeDisabled();
    fireEvent.click(await screen.findByLabelText(/账单系统/));
    click('保存分享');
    await waitFor(() => expect(batch).toHaveBeenCalledExactlyOnceWith(poolUrl + '/batch-share', {
      kind: 'containers', asset_ids: ['a', 'b'], share_all: false, shared_system_ids: ['sys2'],
    }));
  });

  it('hides both delete actions from non-admin architecture managers even with stale delete flags', async () => {
    auth.isAdmin = false;
    auth.hasPerm = perm => ['arch:edit', 'arch:manage'].includes(perm);
    const batch = renderPool({ hosts: [host('1'), host('2')] });
    await screen.findByLabelText('选择 vm-1');
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
    selectPage();
    expect(screen.queryByRole('button', { name: '批量删除' })).not.toBeInTheDocument();
    click('批量分享');
    fireEvent.click(checkbox('分享给全部应用系统'));
    click('保存分享');
    await waitFor(() => expect(batch).toHaveBeenCalledExactlyOnceWith(poolUrl + '/batch-share', {
      kind: 'hosts', asset_ids: ['1', '2'], share_all: true, shared_system_ids: [],
    }));
  });

  it.each([
    ['middlewares', '中间件集群', 'redis-a'],
    ['storages', '共享存储', 'pvc-a'],
  ])('shares selected %s with all systems after switching from a specific target', async (kind, tab, name) => {
    const batch = renderPool({
      [kind]: ['a', 'b'].map(id => ({
        id, status: 'active', allocation_mode: 'exclusive', owner_system_id: 'sys0', can_share: true,
        ...(kind === 'middlewares' ? { mw_type: 'Redis', name: 'redis-' + id, endpoints: [] }
          : { storage_type: 'pvc', nfs_direct_name: 'pvc-' + id }),
      })),
    });
    fireEvent.click(await screen.findByText(tab + ' (2)'));
    await screen.findByText(name);
    selectPage();
    click('批量分享');
    fireEvent.click(await screen.findByLabelText(/账单系统/));
    fireEvent.click(checkbox('分享给全部应用系统'));
    click('保存分享');
    await waitFor(() => expect(batch).toHaveBeenCalledExactlyOnceWith(poolUrl + '/batch-share', {
      kind, asset_ids: ['a', 'b'], share_all: true, shared_system_ids: [],
    }));
    await waitFor(() => expect(checkbox('全选本页')).not.toBeChecked());
  });

  it('supports single and batch sharing as well as batch deletion for external relations', async () => {
    const batch = renderPool({ externals: ['A', 'B'].map(id => ({
      id, peer_system_name: '渠道' + id, direction: 'upstream', peer_ips: [], peer_ports: [],
      owner_system_id: 'sys0', can_delete: true, can_share: true, allocation_mode: 'exclusive', shared_system_ids: [],
    })) });
    fireEvent.click(await screen.findByText('外部系统 (2)'));
    await screen.findByText('渠道A');
    fireEvent.click(screen.getAllByRole('button', { name: '分享' })[0]);
    fireEvent.click(await screen.findByLabelText(/支付系统/));
    click('保存分享');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const action = apiFetchMock.mock.calls.find(([path]) => path === poolUrl + '/externals/A/action');
    expect(action?.[1].method).toBe('POST');
    expect(JSON.parse(action![1].body)).toEqual({ action: 'set_share', share_all: false, shared_system_ids: ['sys1'] });
    selectPage();
    click('批量分享');
    fireEvent.click(await screen.findByLabelText(/账单系统/));
    click('保存分享');
    await waitFor(() => expect(batch).toHaveBeenCalledExactlyOnceWith(poolUrl + '/batch-share', {
      kind: 'externals', asset_ids: ['A', 'B'], share_all: false, shared_system_ids: ['sys2'],
    }));
    await waitFor(() => expect(checkbox('全选本页')).not.toBeChecked());
    selectPage();
    click('批量删除');
    click('确认删除');
    await waitFor(() => expect(batch).toHaveBeenNthCalledWith(2, poolUrl + '/batch-delete', {
      kind: 'externals', asset_ids: ['A', 'B'],
    }));
  });
});
