import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { ImStatsPage } from './ImStatsPage';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { username: 'admin', display_name: 'Admin', role: 'admin', permissions: ['*'], is_admin: true },
    isAdmin: true,
    hasPerm: () => true,
    canAccessDomain: () => true,
  }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

describe('ImStatsPage workspace', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('renders jobs, previews ES metrics without sending, and relays via gateway', async () => {
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/im-stats/meta') {
        return Promise.resolve({
          datasources: [{ id: 'es_main', name: '主 ES 集群', endpoint: 'http://es:9200', enabled: true }],
          gateway_targets: [{ id: 'gw_prod', name: '生产网关', env: 'prod', status: 'online', enabled: true }],
          presets: [
            {
              key: 'smt',
              name: '积分中心',
              description: '积分中心统计',
              format_style: 'standard',
              metric_count: 7,
              has_secondary_cluster: false,
            },
          ],
        });
      }
      if (url === '/api/v2/im-stats/jobs') {
        return Promise.resolve([
          {
            id: 'usj_1',
            name: '积分中心',
            system_name: '营销互动平台',
            description: '积分中心日统计',
            title_template: '【积分中心】{date}数据统计',
            enabled: true,
            schedule_time: '08:00',
            schedule_weekdays: [0, 1, 2, 3, 4, 5, 6],
            timezone: 'Asia/Shanghai',
            time_range: 'yesterday',
            default_datasource_id: 'es_main',
            default_datasource_name: '主 ES 集群',
            gateway_target_id: 'gw_prod',
            gateway_target_name: '生产网关',
            receivers: ['ops_a'],
            format_style: 'standard',
            prepend_timestamp: false,
            metrics: [
              {
                name: '总体TPS',
                group: '',
                datasource_id: '',
                index: 'points-gw',
                query: 'message: "gwReturn"',
                metric_type: 'standard',
                calc_tps: true,
                success_mode: 'none',
                success_field: '',
                success_codes: [],
                success_query: '',
                agg_fields: [],
                agg_size: 100,
                agg_label: '数量',
                enabled: true,
              },
            ],
            next_run_at: '2026-12-08T08:00:00+08:00',
            last_run: null,
            created_by: 'admin',
            updated_by: 'admin',
            created_at: '2026-12-07T08:00:00Z',
            updated_at: '2026-12-07T08:00:00Z',
          },
        ]);
      }
      if (url.startsWith('/api/v2/im-stats/logs')) {
        return Promise.resolve([]);
      }
      if (url === '/api/v2/im-stats/jobs/usj_1/preview' && opts?.method === 'POST') {
        return Promise.resolve({
          date_label: '2026-12-06',
          time_range: 'yesterday',
          timezone: 'Asia/Shanghai',
          metric_count: 1,
          error_count: 0,
          results: [
            {
              name: '总体TPS',
              group: '',
              datasource_id: 'es_main',
              datasource_name: '主 ES 集群',
              index: 'points-gw',
              query: 'message: "gwReturn"',
              metric_type: 'standard',
              count: 12345,
              max_tps: 88,
              max_tps_time: '10:15:30',
              has_success_rate: false,
              success_rate: 0,
              dimensions: [],
              error: '',
            },
          ],
          rendered_text: '【积分中心】2026-12-06数据统计\n总体TPS: 12345 TPS:88 10:15:30',
        });
      }
      if (url === '/api/v2/im-stats/jobs/usj_1/run' && opts?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          preview: {
            date_label: '2026-12-06',
            time_range: 'yesterday',
            timezone: 'Asia/Shanghai',
            metric_count: 1,
            error_count: 0,
            results: [],
            rendered_text: '【积分中心】2026-12-06数据统计\n总体TPS: 12345 TPS:88 10:15:30',
          },
        });
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <UnsavedGuardProvider><ImStatsPage /></UnsavedGuardProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('数据日报 · 企业 IM业务统计')).toBeInTheDocument();
    expect(await screen.findByText('points-gw')).toBeInTheDocument();
    expect(screen.getAllByText('营销互动平台').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('系统名：营销互动平台')).toBeInTheDocument();
    expect(screen.getByLabelText('按系统名筛选')).toBeInTheDocument();

    // Open edit drawer and verify system_name input is populated
    fireEvent.click(screen.getByRole('button', { name: /编辑/ }));
    expect(await screen.findByDisplayValue('营销互动平台')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /编辑/ }));
    fireEvent.click(screen.getByText('新增指标'));
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByText('继续编辑'));
    fireEvent.click(screen.getByText('取消'));
    fireEvent.click(screen.getByText('放弃并离开'));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /试算预览/ }));
    expect(await screen.findByText(/【积分中心】2026-12-06数据统计/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /立即推送 企业 IM/ }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/v2/im-stats/jobs/usj_1/run',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    fireEvent.click(screen.getByText('删除'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('积分中心');
    expect(apiFetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByText('确认删除'));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/im-stats/jobs/usj_1', { method: 'DELETE' }));
  });
});
