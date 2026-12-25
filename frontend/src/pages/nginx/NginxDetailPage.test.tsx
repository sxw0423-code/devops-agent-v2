import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NginxDetailPage } from './NginxDetailPage';

const apiFetchMock = vi.fn();
const streamChatMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  streamChat: (...args: unknown[]) => streamChatMock(...args),
}));

const MOCK_TOPO = {
  instance: {
    id: 'ngx_01',
    name: '订单核心网关-dev',
    bastion_host_id: 'dev_bastion',
    nodes: ['10.20.1.11', '10.20.1.12'],
    conf_path: '/etc/nginx/nginx.conf',
    owner_username: 'zhangsan',
    shared_users: ['lisi'],
    probe_meta: { version: 'nginx/1.24.0', nginx_bin: '/usr/sbin/nginx', run_user: 'nginx', syntax_ok: true },
    enabled: true,
    is_owner: true,
    can_manage: true,
    can_approve: true,
  },
  domains: [
    {
      id: 'd1',
      block_id: 'server:api.order.internal:443#0',
      name: 'api.order.internal',
      all_names: ['api.order.internal'],
      listen: '443',
      ssl: true,
      file_path: '/etc/nginx/conf.d/order.conf',
      routes: [
        {
          id: 'r1',
          block_id: 'loc:1',
          order: '01',
          mod: '^~',
          path: '/v1/order',
          target_type: 'upstream',
          target: 'order_api_pool',
          policies: ['读超时 30s'],
          snippet: ['location ^~ /v1/order {', '    proxy_pass http://order_api_pool;', '}'],
          file_path: '/etc/nginx/conf.d/order.conf',
        },
        {
          id: 'r2',
          block_id: 'loc:2',
          order: '02',
          mod: '=',
          path: '/healthz',
          target_type: 'return',
          target: '200 "ok"',
          policies: ['不记日志'],
          snippet: ['location = /healthz {', '    return 200 "ok";', '}'],
          file_path: '/etc/nginx/conf.d/order.conf',
        },
      ],
    },
  ],
  upstreams: {
    order_api_pool: {
      name: 'order_api_pool',
      block_id: 'upstream:order_api_pool',
      strategy: 'Weighted Round-Robin',
      file_path: '/etc/nginx/conf.d/order.conf',
      servers: [
        { addr: '10.20.2.10:8080', weight: 5, max_fails: 3, state: 'active' },
        { addr: '10.20.2.11:8080', weight: 5, max_fails: 3, state: 'active' },
      ],
      snippet: ['upstream order_api_pool {', '    server 10.20.2.10:8080 weight=5;', '}'],
    },
  },
  references: { order_api_pool: ['api.order.internal /v1/order'] },
  summary: { domain_count: 1, route_count: 2, upstream_count: 1, backend_total: 2, backend_active: 2, backend_down: 0 },
  fetched_at: '2026-11-29T12:00:00Z',
};

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/nginx/ngx_01']}>
        <Routes>
          <Route path="/nginx/:instanceId" element={<NginxDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('NginxDetailPage in-page AI drawer', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    streamChatMock.mockReset();
    apiFetchMock.mockImplementation((path: string) => {
      if (path.endsWith('/topology')) return Promise.resolve(MOCK_TOPO);
      if (path.endsWith('/history')) return Promise.resolve([]);
      if (path.endsWith('/propose')) return Promise.resolve({ approval_id: 'apr_9901', version: 1 });
      if (path.endsWith('/approve')) return Promise.resolve({ version: 2, status: 'applied' });
      return Promise.resolve({});
    });
  });

  it('requires confirmation before rolling back the selected applied change with its version', async () => {
    apiFetchMock.mockImplementation(async (path: string) => path.endsWith('/history')
      ? [{ id: 'apr_1', version: 4, status: 'applied', title: '网关调权', created_at: '2026-12-02T07:00:00Z' }]
      : MOCK_TOPO);
    renderPage();
    fireEvent.click(await screen.findByText(/历史变更与回滚/));
    fireEvent.click(await screen.findByText('一键回滚'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('网关调权');
    expect(apiFetchMock.mock.calls.some(([url]) => url.endsWith('/rollback'))).toBe(false);
    fireEvent.click(screen.getByText('确认回滚'));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/approvals/apr_1/rollback',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('"expected_version":4') })));
  });

  it('toggles in-page AI drawer, updates bound context on route switch, and prefills on 调权', async () => {
    renderPage();
    await screen.findByText('订单核心网关-dev');

    const toggleBtn = screen.getByRole('button', { name: /AI 配置助手/ });
    fireEvent.click(toggleBtn);
    expect(screen.getAllByRole('button', { name: /收起 AI 助手/ })).toHaveLength(2);
    const drawer = screen.getByRole('complementary', { name: 'AI 配置变更助手' });
    expect(within(drawer).getByText('api.order.internal ^~ /v1/order → order_api_pool')).toBeInTheDocument();

    // Switch route -> drawer context subtitle updates dynamically
    fireEvent.click(screen.getByRole('button', { name: /\/healthz/ }));
    expect(within(drawer).getByText('api.order.internal = /healthz')).toBeInTheDocument();

    // Switch back and click 调权 -> prefills input without navigating away
    fireEvent.click(screen.getByRole('button', { name: /\/v1\/order/ }));
    fireEvent.click(screen.getAllByRole('button', { name: '调权' })[0]);
    const input = screen.getByPlaceholderText(/输入 Nginx 变更指令/) as HTMLTextAreaElement;
    expect(input.value).toContain('order_api_pool');
    expect(input.value).toContain('10.20.2.10:8080');
  });

  it('auto-sends on 摘流, renders inline preview card, and refreshes topology after self-approve', async () => {
    streamChatMock.mockImplementation(async (_req: unknown, onEv: (ev: { type: string; data: Record<string, unknown> }) => void) => {
      onEv({ type: 'run.start', data: { session_id: 'sess_ngx_1' } });
      onEv({
        type: 'artifact.card',
        data: {
          kind: 'nginx_change_preview',
          title: 'Nginx 变更预览 · 摘流 10.20.2.10:8080',
          payload: {
            instance_id: 'ngx_01',
            owner_username: 'zhangsan',
            nodes: ['10.20.1.11', '10.20.1.12'],
            can_self_approve: true,
            preview_digest: 'sha256abcdef',
            unified_diff: '- server 10.20.2.10:8080 weight=5;\n+ server 10.20.2.10:8080 weight=5 down;',
            reason: '摘流维护',
            blast_radius: { affected_routes: ['api.order.internal /v1/order'], risk_level: 'L2', warnings: [] },
          },
        },
      });
      onEv({ type: 'run.done', data: {} });
    });

    renderPage();
    await screen.findByText('订单核心网关-dev');
    fireEvent.click(screen.getAllByRole('button', { name: '摘流' })[0]);

    await screen.findByText('Nginx 变更预览 · 摘流 10.20.2.10:8080');
    expect(streamChatMock).toHaveBeenCalledWith(
      expect.objectContaining({ explicit_domain: 'nginx', message: expect.stringContaining('instance_id=ngx_01') }),
      expect.any(Function),
      expect.any(AbortSignal),
    );

    const topoCallsBefore = apiFetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/topology')).length;
    fireEvent.click(screen.getByRole('button', { name: /自审并滚动生效/ }));

    await waitFor(() => {
      const topoCallsAfter = apiFetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/topology')).length;
      expect(topoCallsAfter).toBeGreaterThan(topoCallsBefore);
    });
    expect(screen.getByText(/已生效（单号 apr_9901）/)).toBeInTheDocument();
  });
});
