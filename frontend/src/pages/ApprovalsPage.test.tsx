import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { ApprovalsPage, type ApprovalItem } from './ApprovalsPage';

const apiFetchMock = vi.fn();
const mockAuthUser = { username: 'admin', is_admin: true };

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: mockAuthUser,
    loading: false,
    isAdmin: mockAuthUser.is_admin,
    hasPerm: () => mockAuthUser.is_admin,
    canAccessDomain: () => true,
  }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

function makeApproval(i: number, overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: `apr_${String(i).padStart(2, '0')}`,
    domain: i % 2 === 0 ? 'elastalert' : 'nginx',
    action: 'update',
    title: `变更审批单 #${i}`,
    target_ref: i % 2 === 0 ? `pay/rule_${i}.yaml` : `ngx_inst_${i}`,
    reason: `例行变更原因 ${i}`,
    status: i <= 3 ? 'pending' : i <= 8 ? 'applied' : 'rejected',
    requester: i % 3 === 0 ? 'alice' : 'bob',
    approver: i <= 3 ? null : 'admin',
    version: 1,
    diff_summary: { unified_diff: '--- a\n+++ b\n+new_line' },
    can_review: true,
    can_delete: true,
    created_at: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`,
    ...overrides,
  };
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ApprovalsPage />
    </QueryClientProvider>,
  );
}

describe('ApprovalsPage governance table & actions', () => {
  beforeEach(() => {
    mockAuthUser.username = 'admin';
    mockAuthUser.is_admin = true;
    apiFetchMock.mockReset();
    vi.clearAllMocks();
  });

  it('shows post-execution warnings for both applied and rolled-back approvals', async () => {
    let item = makeApproval(2);
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v2/approvals?')) return [item];
      const rollback = url.endsWith('/rollback');
      item = { ...item, status: rollback ? 'rolled_back' : 'applied', version: item.version + 1,
        result: { operation_id: 'op1', warnings: [rollback ? '审计记录写入失败' : '规则台账同步失败'] } };
      return item;
    });
    renderPage();
    fireEvent.click(await screen.findByLabelText('查看 变更审批单 #2'));
    fireEvent.click(screen.getByRole('button', { name: '通过并原子下发' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('规则台账同步失败');
    expect(toast.warning).toHaveBeenCalledWith('审批通过，变更已生效', { description: '规则台账同步失败' });
    fireEvent.click(screen.getByRole('button', { name: '一键回滚至生效前版本' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('审计记录写入失败'));
    expect(toast.warning).toHaveBeenCalledWith('已回滚', { description: '审计记录写入失败' });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('refreshes the receipt and retries partial rollbacks with the latest version', async () => {
    let item = makeApproval(5, { version: 3 });
    const submitted: number[] = [];
    apiFetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url.startsWith('/api/v2/approvals?')) return [item];
      submitted.push(JSON.parse(String(opts?.body)).expected_version);
      if (submitted.length === 1) {
        item = { ...item, version: 5, result: { rollback_attempt: { message: '仅部分回滚成功' } } };
        throw new Error('第二台节点冲突');
      }
      return { ...item, status: 'rolled_back', version: 7, result: {} };
    });
    renderPage();
    fireEvent.click(await screen.findByLabelText('查看 变更审批单 #5'));
    const rollback = () => fireEvent.click(screen.getByRole('button', { name: '一键回滚至生效前版本' }));
    rollback();
    expect(await screen.findByRole('alert')).toHaveTextContent('仅部分回滚成功');
    rollback();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已回滚'));
    expect(submitted).toEqual([3, 5]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('supports search, multi-select filtering, pagination, and inline approve/reject/delete', async () => {
    const mockItems = Array.from({ length: 22 }, (_, idx) => makeApproval(idx + 1));
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url.startsWith('/api/v2/approvals?')) return Promise.resolve(mockItems);
      if (url.endsWith('/approve') && opts?.method === 'POST') {
        return Promise.resolve({ ...mockItems[0], status: 'applied', version: 2, approver: 'admin' });
      }
      if (url.endsWith('/reject') && opts?.method === 'POST') {
        return Promise.resolve({ ...mockItems[1], status: 'rejected', version: 2, approver: 'admin' });
      }
      if (opts?.method === 'DELETE') {
        return Promise.resolve({ ok: true, id: 'apr_01', deleted: true });
      }
      return Promise.resolve({});
    });

    renderPage();

    // Wait for table rows to load (22 items, default 20/page -> 2 pages, newest first)
    expect(await screen.findByText('变更审批单 #22')).toBeInTheDocument();
    expect(screen.getByText(/待审批 3/)).toBeInTheDocument();
    expect(screen.getByText(/第 1\/2 页/)).toBeInTheDocument();
    expect(screen.queryByText('变更审批单 #1')).not.toBeInTheDocument();

    // Navigate to page 2
    fireEvent.click(screen.getByLabelText('下一页'));
    expect(screen.getByText(/第 2\/2 页/)).toBeInTheDocument();
    expect(screen.getByText('变更审批单 #1')).toBeInTheDocument();

    // Filter by domain via MultiSelectFilter
    fireEvent.click(screen.getByRole('combobox', { name: '按领域筛选' }));
    fireEvent.click(screen.getByRole('option', { name: /Nginx/ }));
    expect(screen.queryByText('变更审批单 #2')).not.toBeInTheDocument();

    // Filter by search keyword
    fireEvent.change(screen.getByPlaceholderText(/搜索标题/), { target: { value: 'ngx_inst_1' } });
    expect(screen.getByText('变更审批单 #1')).toBeInTheDocument();
    expect(screen.queryByText('变更审批单 #3')).not.toBeInTheDocument();

    // Inline Approve & Reject on pending item #1
    fireEvent.click(screen.getByRole('button', { name: '通过' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/v2/approvals/apr_01/approve',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/v2/approvals/apr_01/reject',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Inline Delete with confirmation dialog
    fireEvent.click(screen.getByLabelText('删除 变更审批单 #1'));
    expect(screen.getByText('确认删除审批记录')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/v2/approvals/apr_01',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  it('hides review actions for non-admin host_ops requester while allowing admin self-initiated host_ops approval', async () => {
    mockAuthUser.username = 'bob';
    mockAuthUser.is_admin = false;
    const bobItems: ApprovalItem[] = [
      makeApproval(1, {
        id: 'apr_bob_self',
        domain: 'host_ops',
        action: 'useradd_app',
        title: '批量创建应用用户 · 10.20.10.11',
        requester: 'bob',
        status: 'pending',
        can_review: false,
      }),
      makeApproval(2, {
        id: 'apr_other_hostops',
        domain: 'host_ops',
        action: 'nfs_mount',
        title: '新增 NFS 挂载 · 10.20.10.12',
        requester: 'alice',
        status: 'pending',
        can_review: false,
      }),
    ];
    apiFetchMock.mockResolvedValue(bobItems);

    const { unmount } = renderPage();
    expect(await screen.findByText('批量创建应用用户 · 10.20.10.11')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '通过' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('查看 批量创建应用用户 · 10.20.10.11'));
    expect(await screen.findByText('主机受控变更仅允许管理员审批，操作本人无权确认审批。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '通过并原子下发' })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: '关闭' })[0]);

    fireEvent.click(screen.getByLabelText('查看 新增 NFS 挂载 · 10.20.10.12'));
    expect(await screen.findByText('主机受控变更仅允许管理员审批。')).toBeInTheDocument();
    unmount();

    // Admin viewing self-initiated host_ops approval sees Approve & Reject actions
    mockAuthUser.username = 'admin';
    mockAuthUser.is_admin = true;
    apiFetchMock.mockResolvedValue([
      makeApproval(3, {
        id: 'apr_admin_self',
        domain: 'host_ops',
        action: 'useradd_app',
        title: '批量创建应用用户 · 10.20.10.20',
        requester: 'admin',
        status: 'pending',
        can_review: true,
      }),
    ]);
    renderPage();
    expect(await screen.findByText('批量创建应用用户 · 10.20.10.20')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '通过' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument();
  });
});
