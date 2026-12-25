import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { SettingsUsersPage } from './SettingsAccessPage';
import { SettingsApiKeysPage } from './SettingsApiKeysPage';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'admin-1', username: 'admin', display_name: '管理员', role: 'admin' } }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <UnsavedGuardProvider>{ui}</UnsavedGuardProvider>
    </QueryClientProvider>
  );
}

describe('Split SettingsUsersPage & SettingsApiKeysPage', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('SettingsUsersPage supports server pagination, source filter, and excludes API Keys section', async () => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/v2/auth/users?')) {
        const parsed = new URL(url, 'http://localhost');
        const page = Number(parsed.searchParams.get('page') || '1');
        const source = parsed.searchParams.get('auth_source') || '';
        if (source === 'ldap') {
          return Promise.resolve({
            items: [
              { id: 'u-ldap', username: 'zhangsan', display_name: '张三', role: 'operator', permissions: ['es_ops:use'], auth_source: 'ldap', is_active: true },
              { id: 'u-unnamed', username: 'lisi', display_name: 'lisi', role: 'operator', permissions: [], auth_source: 'ldap', is_active: true },
            ],
            total: 2,
            page: 1,
            page_size: 20,
            total_pages: 1,
          });
        }
        return Promise.resolve({
          items: page === 1
            ? [{ id: 'u-1', username: 'alice', display_name: 'Alice', role: 'operator', permissions: ['es_ops:use'], auth_source: 'local', is_active: true }]
            : [{ id: 'u-2', username: 'bob', display_name: 'Bob', role: 'operator', permissions: ['es_ops:use'], auth_source: 'ldap', is_active: true }],
          total: 25,
          page,
          page_size: 20,
          total_pages: 2,
        });
      }
      if (url === '/api/v2/auth/permissions/catalog') return Promise.resolve({ groups: [], all_label: '全部权限' });
      if (url === '/api/v2/auth/ldap-default-permissions') return Promise.resolve({ permissions: [] });
      return Promise.resolve([]);
    });

    render(wrap(<SettingsUsersPage />));

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('25')).toBeInTheDocument();
    expect(screen.queryByText('签发密钥')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('Bob')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'LDAP' }));
    expect(await screen.findByText('张三')).toBeInTheDocument();
    expect(screen.getByText('@zhangsan')).toBeInTheDocument();
    expect(screen.getByText('@lisi')).toBeInTheDocument();
    expect(screen.queryByText('lisi')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('搜索用户'), { target: { value: '张三' } });
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining(`q=${encodeURIComponent('张三')}`)));
  });

  it('anchors personal permissions to the viewport and saves only the edited user on outside click', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v2/auth/users?')) return [
        { id: 'member', username: 'alice', display_name: 'Alice', auth_source: 'ldap', is_active: true, permissions: ['arch:read'] },
      ];
      if (url.endsWith('/permissions/catalog')) return {
        groups: [{ domain: 'arch', label: '架构', items: [{ code: 'arch:edit', label: '编辑' }] }],
      };
      return { permissions: [] };
    });
    render(wrap(<SettingsUsersPage />));
    fireEvent.click(await screen.findByRole('button', { name: 'arch:read' }));
    const edit = await screen.findByRole('checkbox', { name: /arch:edit/ });
    expect(edit.closest('.lg-overlay')).toHaveStyle({ position: 'fixed' });
    fireEvent.click(edit);
    expect(edit).toBeChecked();
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/auth/users/member', {
      method: 'PUT', body: JSON.stringify({ permissions: ['arch:read', 'arch:edit'] }),
    }));
    expect(edit).not.toBeInTheDocument();
  });

  it('revokes only after confirming the active key by its visible prefix', async () => {
    apiFetchMock.mockResolvedValue([
      { id: 'k1', name: '测试调用', key_prefix: 'dva_abc1', scopes: [], is_active: true },
    ]);
    render(wrap(<SettingsApiKeysPage />));
    fireEvent.click(await screen.findByText('吊销'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('dva_abc1');
    fireEvent.click(screen.getByText('取消'));
    expect(apiFetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByText('吊销'));
    fireEvent.click(screen.getByText('确认吊销'));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/auth/api-keys/k1', { method: 'DELETE' }));
  });

  it('SettingsApiKeysPage lists keys, filters status, and issues a new key', async () => {
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/auth/api-keys' && (!opts || opts.method === 'GET')) {
        return Promise.resolve([
          { id: 'k1', name: '客诉分诊接入', key_prefix: 'dva_abc1', scopes: ['es_ops:triage'], rate_limit_per_min: 60, is_active: true, last_used_at: null },
          { id: 'k2', name: '旧版网关', key_prefix: 'dva_old9', scopes: ['es_ops:chat'], rate_limit_per_min: 30, is_active: false, last_used_at: null },
        ]);
      }
      if (url === '/api/v2/auth/api-keys' && opts?.method === 'POST') {
        return Promise.resolve({ plaintext_key: 'dva_live_secret_token_999' });
      }
      return Promise.resolve({});
    });

    render(wrap(<SettingsApiKeysPage />));

    expect(await screen.findByText('客诉分诊接入')).toBeInTheDocument();
    expect(screen.getByText('旧版网关')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '有效' }));
    expect(screen.getByText('客诉分诊接入')).toBeInTheDocument();
    expect(screen.queryByText('旧版网关')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /签发密钥/ }));
    fireEvent.change(screen.getByPlaceholderText(/客诉工单自动分诊平台/), { target: { value: 'HiAgent 工作流' } });
    fireEvent.click(screen.getByRole('button', { name: '立即签发' }));

    await waitFor(() => {
      expect(screen.getByText('dva_live_secret_token_999')).toBeInTheDocument();
    });
  });
});
