import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NginxInstancesPage } from './NginxInstancesPage';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { username: 'zhangsan', display_name: '张三', role: 'admin', is_admin: true, permissions: ['*'] },
    hasPerm: () => true,
  }),
}));

const INITIAL_INSTANCE = {
  id: 'ngx_01',
  name: '订单核心网关-dev',
  bastion_host_id: 'dev_bastion',
  nodes: ['10.20.1.11'],
  conf_path: '/etc/nginx/nginx.conf',
  owner_username: 'zhangsan',
  shared_users: [],
  probe_meta: {
    version: 'nginx/1.24.0',
    syntax_ok: false,
    syntax_output: 'nginx: [emerg] invalid directive',
    last_probed_at: '2026-11-29T10:00:00Z',
  },
  enabled: true,
  is_owner: true,
  can_manage: true,
  can_approve: true,
};

describe('NginxInstancesPage re-probe', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('confirms removing an instance without changing its host configuration', async () => {
    apiFetchMock.mockResolvedValue([INITIAL_INSTANCE]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><NginxInstancesPage /></MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByLabelText('移除纳管'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(INITIAL_INSTANCE.name);
    fireEvent.click(screen.getByText('取消'));
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText('移除纳管'));
    fireEvent.click(screen.getByText('确认移除'));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/nginx/instances/ngx_01', { method: 'DELETE' }));
  });

  it('re-probes an instance row and updates status badge and version in place', async () => {
    apiFetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/v2/nginx/instances') return Promise.resolve([INITIAL_INSTANCE]);
      if (path === '/api/v2/nginx/instances/ngx_01/probe' && init?.method === 'POST') {
        return Promise.resolve({
          ...INITIAL_INSTANCE,
          probe_meta: {
            version: 'nginx/1.26.2',
            syntax_ok: true,
            syntax_output: 'syntax is ok',
            last_probed_at: '2026-12-02T07:00:00Z',
          },
        });
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <NginxInstancesPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByText('订单核心网关-dev');
    expect(screen.getByText('语法告警')).toBeInTheDocument();
    expect(screen.getByText('nginx/1.24.0')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重新探测 订单核心网关-dev' }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/nginx/instances/ngx_01/probe', { method: 'POST' });
    });
    await screen.findByText('正常');
    expect(screen.getByText('nginx/1.26.2')).toBeInTheDocument();
  });
});
